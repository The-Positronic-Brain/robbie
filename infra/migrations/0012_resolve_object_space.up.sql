-- 0012 — resolving an object's space before a scoped transaction can be opened.
--
-- The chicken-and-egg from migration 0006, in a second place. A command route addressed as
-- POST /v1/claims/{id}/retract knows the claim id but not its space, and withTenantTransaction
-- needs the space up front. Reading it first requires a transaction, which requires the space.
--
-- Doing that lookup in a context-less transaction — which is what the route helpers originally
-- did — returns nothing at all, because FORCE RLS denies by default. The symptom was every
-- id-addressed command returning 404.
--
-- Same answer as 0006: one narrow SECURITY DEFINER function that answers exactly this
-- question. It is constrained to spaces the caller can already reach (list_user_spaces), so it
-- cannot be used to discover that an object exists elsewhere — the id of an object in another
-- tenant returns no row, indistinguishable from an id that was never issued (§8.4).

CREATE OR REPLACE FUNCTION resolve_object_space(
  p_user_id         uuid,
  p_organization_id uuid,
  p_object_type     text,
  p_object_id       uuid
) RETURNS TABLE (space_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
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
  ) s
  WHERE s.organization_id = p_organization_id
    -- The caller must already be able to reach the space. Without this the function would
    -- report the location of any object in the installation.
    AND s.space_id IN (SELECT id FROM list_user_spaces(p_user_id, p_organization_id));
END;
$$;

REVOKE EXECUTE ON FUNCTION resolve_object_space(uuid, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_object_space(uuid, uuid, text, uuid) TO robbie_app;
