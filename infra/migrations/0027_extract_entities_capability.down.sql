-- Back to 0026: the grant is removed, so every entity job goes back to `extract_claims`,
-- whatever its state. Leaving a leased or retryable one on `extract_entities` would strand it:
-- no principal would hold the capability it asks for.
UPDATE ai_jobs
   SET required_capability = 'extract_claims'
 WHERE job_type = 'extract_entities' AND required_capability = 'extract_entities';
UPDATE service_principals
   SET capabilities = capabilities - 'extract_entities'
 WHERE capabilities ? 'extract_entities';
