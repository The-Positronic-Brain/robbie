-- Back to 0026: the `extract_entities` grant is removed.
--
-- Below 0027 no worker can be trusted with an entity job: none holds the capability it asks for,
-- and routing it back to `extract_claims` would hand it to workers that have no handler for it
-- and fail it for good. So every entity job not yet finished is cancelled, lease included; a
-- person can ask for the backfill again once entities are back. Finished jobs keep their record.
UPDATE ai_jobs
   SET status = 'cancelled', leased_by_worker = NULL, leased_at = NULL, lease_until = NULL,
       updated_at = now()
 WHERE job_type = 'extract_entities' AND status IN ('pending', 'leased', 'failed');
UPDATE service_principals
   SET capabilities = capabilities - 'extract_entities'
 WHERE capabilities ? 'extract_entities';
