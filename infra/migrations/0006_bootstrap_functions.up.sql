-- 0006 — bootstrap resolvers (spec §8.1, §7.5).
--
-- There is a genuine chicken-and-egg in the RLS design: the policies in 0005 key off
-- app.user_id and app.organization_id, but resolving *which* user and *which* organizations a
-- bearer token corresponds to necessarily happens before any of that context exists. Under
-- the policies, a context-less connection sees zero rows — correctly, and inconveniently.
--
-- The wrong fix is to relax the policies on users/auth_identities so the API can read them
-- unscoped. That would open a directory-enumeration hole for every code path, not just login.
--
-- The right fix is this: three narrow SECURITY DEFINER functions that answer exactly the
-- questions the bootstrap path must ask, and nothing else. Each takes the subject as an
-- argument and returns only that subject's own rows, so there is no query shape that
-- enumerates other users. They are the auditable seam between "unauthenticated" and "scoped".
--
-- Every one pins search_path (§8.3) and is granted only to the runtime roles.

-- Token (issuer, subject) → local user. Returns at most one row, only for that exact pair.
CREATE OR REPLACE FUNCTION resolve_auth_identity(p_issuer text, p_subject text)
RETURNS TABLE (user_id uuid, display_name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.display_name, u.email::text
  FROM auth_identities ai
  JOIN users u ON u.id = ai.user_id
  WHERE ai.issuer = p_issuer
    AND ai.subject = p_subject
    AND u.deleted_at IS NULL;
$$;

-- The organizations a given user belongs to, with their role. Constrained to p_user_id, so it
-- cannot be used to list an organization's members or another user's tenancy.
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
SET search_path = pg_catalog, public
AS $$
  SELECT o.id, o.slug, o.name, o.kind, om.role, o.created_at
  FROM organizations o
  JOIN organization_memberships om ON om.organization_id = o.id
  WHERE om.user_id = p_user_id
    AND o.deleted_at IS NULL
  ORDER BY o.created_at;
$$;

-- The spaces a given user can reach within one organization, with the effective role.
-- Membership in the organization is re-checked here rather than assumed from the caller.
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
SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.organization_id, s.slug, s.name, s.kind,
         COALESCE(
           sm.role,
           -- Organization owners/admins reach every space in the org (§7.4); surface that as
           -- an owner-equivalent role rather than inventing a separate concept.
           CASE WHEN om.role IN ('owner', 'admin') THEN 'owner' END
         ) AS role,
         s.created_at
  FROM spaces s
  JOIN organization_memberships om
    ON om.organization_id = s.organization_id AND om.user_id = p_user_id
  LEFT JOIN space_memberships sm
    ON sm.space_id = s.id AND sm.user_id = p_user_id
  WHERE s.organization_id = p_organization_id
    AND s.deleted_at IS NULL
    AND (sm.role IS NOT NULL OR om.role IN ('owner', 'admin'))
  ORDER BY s.created_at;
$$;

-- A device claimed by a token, confirmed to belong to that user and not revoked. Same
-- reasoning as above: the check happens before app.user_id exists, and scoping it to
-- (user, device) means it cannot enumerate anyone's device list.
CREATE OR REPLACE FUNCTION resolve_user_device(p_user_id uuid, p_device_id uuid)
RETURNS TABLE (id uuid, name text, platform text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT d.id, d.name, d.platform
  FROM devices d
  WHERE d.id = p_device_id
    AND d.user_id = p_user_id
    AND d.revoked_at IS NULL;
$$;

REVOKE EXECUTE ON FUNCTION resolve_user_device(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_user_device(uuid, uuid) TO robbie_app;

REVOKE EXECUTE ON FUNCTION resolve_auth_identity(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION list_user_organizations(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION list_user_spaces(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_auth_identity(text, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION list_user_organizations(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION list_user_spaces(uuid, uuid) TO robbie_app, robbie_worker;
