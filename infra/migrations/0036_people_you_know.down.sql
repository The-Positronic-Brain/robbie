-- Down 0036. Every member can list the whole installation again and add anybody in it by id.
-- Memberships made since stay.

DROP FUNCTION add_space_member_by_username(uuid, text, text);

CREATE OR REPLACE FUNCTION list_people() RETURNS TABLE (id uuid, display_name text, username text)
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

CREATE OR REPLACE FUNCTION add_space_member(p_space_id uuid, p_user_id uuid, p_role text) RETURNS void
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

DROP FUNCTION app_add_member(uuid, uuid, text);
DROP FUNCTION app_lock_space_to_add(uuid);
DROP FUNCTION app_shares_space(uuid);
