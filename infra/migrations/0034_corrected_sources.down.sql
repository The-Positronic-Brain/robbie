-- Back to 0033. No claim, citation or line is lost: a superseded proposal stays superseded, a
-- pending correction stays as an ordinary proposal, and a claim in doubt keeps its reason. What is
-- lost is the marks, so a proposal made from corrected words reads like any other again.
DROP TRIGGER IF EXISTS claims_correction_integrity ON claims;
DROP FUNCTION IF EXISTS claims_correction_integrity();
DROP INDEX IF EXISTS idx_ai_jobs_note_extraction;
DROP INDEX IF EXISTS idx_claims_supersedes;
DROP INDEX IF EXISTS idx_claims_superseded_by;
ALTER TABLE claims
  DROP CONSTRAINT IF EXISTS claims_correction_not_self,
  DROP COLUMN IF EXISTS needs_review_origin,
  DROP COLUMN IF EXISTS proposed_correction_of;
ALTER TABLE claim_support
  DROP CONSTRAINT IF EXISTS claim_support_correction_is_whole,
  DROP COLUMN IF EXISTS source_hash,
  DROP COLUMN IF EXISTS source_corrected_at;
DROP INDEX IF EXISTS idx_claim_support_segment;
ALTER TABLE evidence DROP COLUMN IF EXISTS text_version;
