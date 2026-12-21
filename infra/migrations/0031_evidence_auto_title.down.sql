-- Back to 0030. Derived titles are derived data: dropping them loses nothing a person wrote,
-- and a later up-migration plus the backfill derives them again. The `title_note` capability is
-- taken away from every principal, and any job still waiting for it is cancelled, because no worker
-- could be handed one once the column it writes to is gone.
UPDATE ai_jobs
   SET status = 'cancelled', leased_by_worker = NULL, leased_at = NULL, lease_until = NULL,
       updated_at = now()
 WHERE job_type = 'title_note' AND status IN ('pending', 'leased', 'failed');

UPDATE service_principals
   SET capabilities = capabilities - 'title_note'
 WHERE capabilities ? 'title_note';

ALTER TABLE evidence
  DROP CONSTRAINT IF EXISTS evidence_auto_title_length,
  DROP CONSTRAINT IF EXISTS evidence_auto_title_is_whole,
  DROP CONSTRAINT IF EXISTS evidence_auto_title_source_valid,
  DROP COLUMN IF EXISTS auto_title_source,
  DROP COLUMN IF EXISTS auto_title;
