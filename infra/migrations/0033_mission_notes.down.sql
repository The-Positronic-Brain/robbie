-- Down 0033. What people decided since is lost: `evidence.mission_id` holds one mission per note
-- and no refusals, and writing links into it would claim the capture was made for them.
DROP INDEX claims_newest_in_space;
DROP INDEX evidence_newest_in_space;
DROP TABLE mission_entities;
DROP TABLE mission_evidence;
ALTER TABLE entities DROP CONSTRAINT entities_id_scope;
ALTER TABLE evidence DROP CONSTRAINT evidence_id_scope;
ALTER TABLE missions DROP CONSTRAINT missions_id_scope;
