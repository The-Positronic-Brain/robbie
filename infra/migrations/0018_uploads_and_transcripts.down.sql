-- Restore the migration 0012 definition, without the upload_session and evidence branches.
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


DROP POLICY IF EXISTS upload_sessions_update ON upload_sessions;
DROP POLICY IF EXISTS upload_sessions_insert ON upload_sessions;
DROP POLICY IF EXISTS upload_sessions_read ON upload_sessions;
DROP TABLE IF EXISTS upload_sessions;

DROP INDEX IF EXISTS evidence_by_kind;
DROP INDEX IF EXISTS evidence_by_mission;
ALTER TABLE evidence DROP COLUMN IF EXISTS mission_id;
DROP INDEX IF EXISTS document_segments_timeline;
ALTER TABLE document_segments
  DROP COLUMN IF EXISTS speaker,
  DROP COLUMN IF EXISTS end_ms,
  DROP COLUMN IF EXISTS start_ms;
