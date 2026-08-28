DROP INDEX IF EXISTS idx_claims_created_by_sp;
ALTER TABLE outcomes     DROP CONSTRAINT IF EXISTS outcomes_one_author;
ALTER TABLE missions     DROP CONSTRAINT IF EXISTS missions_one_author;
ALTER TABLE observations DROP CONSTRAINT IF EXISTS observations_one_author;
ALTER TABLE claims       DROP CONSTRAINT IF EXISTS claims_one_author;
ALTER TABLE outcomes     DROP COLUMN IF EXISTS created_by_sp;
ALTER TABLE missions     DROP COLUMN IF EXISTS created_by_sp;
ALTER TABLE observations DROP COLUMN IF EXISTS created_by_sp;
ALTER TABLE claims       DROP COLUMN IF EXISTS created_by_sp;

-- Restore the user-only predicate from migration 0005.
CREATE OR REPLACE FUNCTION app_can_access_space(p_space_id uuid, p_permission text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_space_id = ANY (app_current_space_ids())
     AND has_space_permission(app_current_user_id(), p_space_id, p_permission);
$$;

DROP FUNCTION IF EXISTS has_space_permission_sp(uuid, uuid, text);
