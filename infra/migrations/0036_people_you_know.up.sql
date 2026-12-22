-- Migration 0036 — a person is known to the people they share a space with (ADR 0030).
--
-- 0032 let every member list the whole installation and add anybody in it by id. Both now stop at
-- the people the caller already shares a live, non-personal space with. Somebody else is reached
-- only by naming their exact username.
--
-- Security-sensitive: these are SECURITY DEFINER functions, and they are where the rule is held.

-- Internal. Asked from inside the functions below, as their owner.
CREATE FUNCTION app_shares_space(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM space_memberships sm
      JOIN spaces s ON s.id = sm.space_id
     WHERE sm.user_id = p_user_id
       AND s.organization_id = app_current_organization_id()
       AND s.kind <> 'personal' AND s.deleted_at IS NULL
       AND app_user_space_level(app_current_user_id(), s.id) > 0);
$$;

CREATE OR REPLACE FUNCTION list_people()
RETURNS TABLE (id uuid, display_name text, username text)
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
       AND (u.id = app_current_user_id() OR app_shares_space(u.id))
     ORDER BY u.display_name, u.id;
END;
$$;

-- Internal: the caller's right to add to this space, or a refusal. Asked before anybody is looked
-- up, so that somebody without it learns nothing about who exists.
CREATE FUNCTION app_lock_space_to_add(p_space_id uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_lock_space(p_space_id, true) = 'personal' THEN
    RAISE EXCEPTION 'A personal space has exactly one member. Create a shared space instead.'
      USING ERRCODE = 'RB409';
  END IF;
END;
$$;

-- Internal. A NULL person is one the caller may not name, and every reason for it reads the same.
CREATE FUNCTION app_add_member(p_space_id uuid, p_user_id uuid, p_role text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'No such person.' USING ERRCODE = 'RB404';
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

CREATE OR REPLACE FUNCTION add_space_member(p_space_id uuid, p_user_id uuid, p_role text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_space_to_add(p_space_id);
  PERFORM app_add_member(p_space_id, (
    SELECT u.id FROM organization_memberships om
      JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE om.organization_id = app_current_organization_id() AND om.user_id = p_user_id
       AND (u.id = app_current_user_id() OR app_shares_space(u.id))), p_role);
END;
$$;

CREATE FUNCTION add_space_member_by_username(p_space_id uuid, p_username text, p_role text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_space_to_add(p_space_id);
  PERFORM app_add_member(p_space_id, (
    SELECT u.id FROM organization_memberships om
      JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE om.organization_id = app_current_organization_id()
       AND u.username = lower(p_username)), p_role);
END;
$$;

REVOKE EXECUTE ON FUNCTION app_shares_space(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_lock_space_to_add(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_add_member(uuid, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION add_space_member_by_username(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION add_space_member_by_username(uuid, text, text) TO robbie_app;
