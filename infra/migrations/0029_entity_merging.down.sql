-- Back to 0028. Merged entities become separate again, as if nobody had merged them: no claim
-- link is lost, because merging never rewrote claim_entities. The rows that only existed to
-- register another name (or a renamed root's new name) stay as entities with no claims, and a
-- renamed root keeps its new display name.

-- 0008's constraint comes back. A renamed root and the row that registered its new name share a
-- canonical name and kind, which the constraint forbids: the duplicate gets its full id appended
-- instead of being deleted, so nothing is lost and the key (what links use) is unchanged.
UPDATE entities e SET canonical_name = e.canonical_name || ' [' || e.id::text || ']'
  FROM (
    SELECT id, row_number() OVER (
             PARTITION BY space_id, entity_type, canonical_name
             ORDER BY merged_into NULLS FIRST, created_at, id) AS n
      FROM entities
  ) d
 WHERE d.id = e.id AND d.n > 1;

DROP TRIGGER IF EXISTS entities_merge_integrity ON entities;
DROP FUNCTION IF EXISTS entities_merge_integrity();
DROP INDEX IF EXISTS entities_merged_into;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_not_merged_into_self;
ALTER TABLE entities DROP COLUMN IF EXISTS merged_into;

ALTER TABLE entities
  ADD CONSTRAINT entities_space_id_entity_type_canonical_name_key
  UNIQUE (space_id, entity_type, canonical_name);
