-- 0026 — Entities named by claims (§9.4).
--
-- `entities` has existed since 0008 with nothing writing to it. Extraction now proposes, for each
-- claim, the people, organisations, projects and places it names, and this migration gives
-- those mentions somewhere to live, so two notes about the same person meet in the graph.
--
-- Security-sensitive in three ways, each handled here rather than left to the application:
--
--   * claim_entities is a new tenant table: ENABLE + FORCE row level security, and the same
--     read/insert/update policies as the other cognitive tables (0010).
--   * A mention must not join across the tenancy boundary. Every row involved is individually
--     visible to whoever writes it, so RLS cannot catch a claim in one space linked to an entity
--     in another; a trigger does, as 0022 does for claim support.
--   * Which entities a space has is itself information. Entities are matched by a key computed
--     by the application (case, accents, spacing ignored) and unique per space only, never
--     across spaces, so a lookup in one space says nothing about another.

ALTER TABLE entities ADD COLUMN name_key text;
UPDATE entities SET name_key = lower(regexp_replace(btrim(canonical_name), '\s+', ' ', 'g'))
 WHERE name_key IS NULL;
ALTER TABLE entities ALTER COLUMN name_key SET NOT NULL;
ALTER TABLE entities ADD CONSTRAINT entities_name_key_not_empty CHECK (name_key <> '');
CREATE UNIQUE INDEX entities_space_name_key ON entities (space_id, name_key)
  WHERE deleted_at IS NULL;

CREATE TABLE claim_entities (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  claim_id         uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  entity_id        uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (claim_id, entity_id)
);
CREATE INDEX idx_claim_entities_entity ON claim_entities (entity_id);
CREATE INDEX idx_claim_entities_space ON claim_entities (organization_id, space_id);

CREATE FUNCTION claim_entities_integrity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claim_row  record;
  entity_row record;
BEGIN
  SELECT organization_id, space_id INTO claim_row FROM claims WHERE id = NEW.claim_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_entities: claim % is not visible', NEW.claim_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT organization_id, space_id INTO entity_row FROM entities WHERE id = NEW.entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_entities: entity % is not visible', NEW.entity_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.organization_id <> claim_row.organization_id OR NEW.space_id <> claim_row.space_id
     OR entity_row.organization_id <> claim_row.organization_id
     OR entity_row.space_id <> claim_row.space_id THEN
    RAISE EXCEPTION 'claim_entities: a claim, its entity and the link must share one space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER claim_entities_integrity
  BEFORE INSERT OR UPDATE OF claim_id, entity_id, organization_id, space_id
  ON claim_entities
  FOR EACH ROW EXECUTE FUNCTION claim_entities_integrity();

ALTER TABLE claim_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE claim_entities FORCE  ROW LEVEL SECURITY;

CREATE POLICY claim_entities_read ON claim_entities FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY claim_entities_insert ON claim_entities FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY claim_entities_update ON claim_entities FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );
