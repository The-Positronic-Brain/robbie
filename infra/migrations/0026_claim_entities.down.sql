-- Back to 0025. The entities written since stay; only the links and the key go.
DROP TABLE IF EXISTS claim_entities;
DROP FUNCTION IF EXISTS claim_entities_integrity();
DROP INDEX IF EXISTS entities_space_name_key;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_name_key_not_empty;
ALTER TABLE entities DROP COLUMN IF EXISTS name_key;
