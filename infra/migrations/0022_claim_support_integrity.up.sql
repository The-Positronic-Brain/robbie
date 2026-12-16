-- claim_support ties a claim to the evidence behind it, and acceptance (§11.3) counts those
-- rows. Until now the table held four independent foreign keys, so nothing stopped a support
-- row from citing a segment that belongs to a different document, or evidence from a different
-- space than the claim. RLS cannot catch that: every row involved is individually visible to
-- the person writing it. A claim accepted on mismatched support looks cited and is not.
--
-- This is a trigger rather than composite foreign keys because the rule is conditional (a
-- segment implies its evidence; an observation is optional) and because it has to *fill in*
-- evidence_id when only a segment is given, which a constraint cannot do.
CREATE FUNCTION claim_support_integrity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claim_row  record;
  seg_row    record;
  ev_row     record;
  obs_row    record;
BEGIN
  SELECT organization_id, space_id INTO claim_row FROM claims WHERE id = NEW.claim_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_support: claim % is not visible', NEW.claim_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.organization_id <> claim_row.organization_id OR NEW.space_id <> claim_row.space_id THEN
    RAISE EXCEPTION 'claim_support: support must live in the claim''s own space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF NEW.segment_id IS NOT NULL THEN
    SELECT evidence_id, space_id INTO seg_row FROM document_segments WHERE id = NEW.segment_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'claim_support: segment % is not visible', NEW.segment_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.evidence_id IS NULL THEN
      NEW.evidence_id := seg_row.evidence_id;
    ELSIF NEW.evidence_id <> seg_row.evidence_id THEN
      RAISE EXCEPTION 'claim_support: segment % does not belong to evidence %',
        NEW.segment_id, NEW.evidence_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF NEW.evidence_id IS NOT NULL THEN
    SELECT space_id INTO ev_row FROM evidence WHERE id = NEW.evidence_id;
    IF NOT FOUND OR ev_row.space_id <> claim_row.space_id THEN
      RAISE EXCEPTION 'claim_support: evidence % is not in the claim''s space', NEW.evidence_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF NEW.observation_id IS NOT NULL THEN
    SELECT space_id INTO obs_row FROM observations WHERE id = NEW.observation_id;
    IF NOT FOUND OR obs_row.space_id <> claim_row.space_id THEN
      RAISE EXCEPTION 'claim_support: observation % is not in the claim''s space',
        NEW.observation_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER claim_support_integrity
  BEFORE INSERT OR UPDATE OF claim_id, evidence_id, segment_id, observation_id, space_id
  ON claim_support
  FOR EACH ROW EXECUTE FUNCTION claim_support_integrity();
