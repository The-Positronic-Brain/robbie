-- Back to 0026: waiting entity jobs go back to `extract_claims`, and the grant is removed.
UPDATE ai_jobs
   SET required_capability = 'extract_claims'
 WHERE job_type = 'extract_entities' AND required_capability = 'extract_entities'
   AND status = 'pending';
UPDATE service_principals
   SET capabilities = capabilities - 'extract_entities'
 WHERE capabilities ? 'extract_entities';
