-- 0028 — Every `extract_entities` job asks for `extract_entities` (ADR 0025).
--
-- 0027 moved only the jobs still `pending`. A job `leased` when it ran can go back to the queue
-- when its lease expires, and a `failed` one with attempts left is retried; either would still
-- ask for `extract_claims`, so a worker from before the backfill could take it and fail it for
-- good. This moves every such job, whatever its status: for a finished one it changes nothing
-- that matters, and it leaves no state from which the old routing comes back.
--
-- Security-sensitive in the same way as 0027 (it decides which workers are handed what), and
-- narrower: it grants nothing, only routes entity jobs to the capability 0027 granted.
UPDATE ai_jobs
   SET required_capability = 'extract_entities'
 WHERE job_type = 'extract_entities' AND required_capability <> 'extract_entities';
