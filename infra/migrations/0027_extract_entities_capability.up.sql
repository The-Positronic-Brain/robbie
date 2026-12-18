-- 0027 — A capability of its own for `extract_entities` jobs (ADR 0025).
--
-- The entity backfill first reused `extract_claims` as its required capability. A worker from
-- before the backfill announces `extract_claims` too, would lease the job, find no handler for
-- it and fail it permanently. A separate capability means only a worker that can run the job
-- is ever handed one.
--
-- Security-sensitive, because it changes what service principals are granted. It grants the new
-- capability only to principals that already hold `extract_claims`: the same authority (the
-- extraction model over the same space's text, here only statements derived from it), so
-- nobody gains access they did not have.
UPDATE service_principals
   SET capabilities = capabilities || '["extract_entities"]'::jsonb
 WHERE capabilities ? 'extract_claims'
   AND NOT capabilities ? 'extract_entities';

-- Jobs queued before this migration asked for `extract_claims`; move the ones still waiting.
UPDATE ai_jobs
   SET required_capability = 'extract_entities'
 WHERE job_type = 'extract_entities' AND required_capability = 'extract_claims'
   AND status = 'pending';
