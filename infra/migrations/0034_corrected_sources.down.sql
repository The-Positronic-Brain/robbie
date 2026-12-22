-- Back to 0033. No claim, citation or line is lost: a superseded proposal stays superseded, a
-- pending correction stays as an ordinary proposal, and a claim in doubt keeps its reason.
--
-- It refuses to run, changing nothing, while a live claim still carries a mark: before 0034 a
-- proposal made from corrected words reads like any other, and an accept queued before the
-- correction would be taken. Settle each one first, in the application, by a person: accept it
-- (naming its version), correct it or retract it. To list them:
--
--   SELECT DISTINCT c.space_id, c.id, c.review_state, c.statement
--     FROM claims c LEFT JOIN claim_support s ON s.claim_id = c.id AND s.deleted_at IS NULL
--    WHERE c.deleted_at IS NULL AND c.retracted_at IS NULL
--      AND c.review_state IN ('proposed','tentative','accepted')
--      AND (c.accept_needs_version OR s.source_corrected_at IS NOT NULL);

DO $$
DECLARE
  v_count bigint;
BEGIN
  -- Bound by policies, the check below would count nothing.
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role "%" must be a superuser or have BYPASSRLS', current_user;
  END IF;
  -- Nobody marks a claim between the count and the drop.
  LOCK TABLE evidence, claims, claim_support IN ACCESS EXCLUSIVE MODE;
  SELECT count(*) INTO v_count FROM claims c
   WHERE c.deleted_at IS NULL AND c.retracted_at IS NULL
     AND c.review_state IN ('proposed','tentative','accepted')
     AND (c.accept_needs_version OR EXISTS (
           SELECT 1 FROM claim_support s
            WHERE s.claim_id = c.id AND s.deleted_at IS NULL
              AND s.source_corrected_at IS NOT NULL));
  IF v_count > 0 THEN
    RAISE EXCEPTION '% live claim(s) are marked as made from a source corrected since, and the schema before 0034 cannot say so; nothing was changed', v_count
      USING HINT = 'Accept, correct or retract each one first. The query that lists them is at the top of 0034_corrected_sources.down.sql.';
  END IF;
END
$$;

DROP TRIGGER IF EXISTS claims_correction_integrity ON claims;
DROP FUNCTION IF EXISTS claims_correction_integrity();
DROP INDEX IF EXISTS idx_ai_jobs_note_extraction;
DROP INDEX IF EXISTS idx_claims_supersedes;
DROP INDEX IF EXISTS idx_claims_superseded_by;
ALTER TABLE claims
  DROP CONSTRAINT IF EXISTS claims_correction_not_self,
  DROP COLUMN IF EXISTS accept_needs_version,
  DROP COLUMN IF EXISTS needs_review_origin,
  DROP COLUMN IF EXISTS proposed_correction_of;
ALTER TABLE claim_support
  DROP CONSTRAINT IF EXISTS claim_support_correction_is_whole,
  DROP COLUMN IF EXISTS source_meaning_changed,
  DROP COLUMN IF EXISTS source_hash,
  DROP COLUMN IF EXISTS source_corrected_at;
DROP INDEX IF EXISTS idx_claim_support_segment;
ALTER TABLE evidence
  DROP COLUMN IF EXISTS reading_requested_at,
  DROP COLUMN IF EXISTS text_version;
