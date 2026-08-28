-- 0015 — let brain-worker enqueue AI jobs.
--
-- brain-worker creates `embed` jobs when it finishes segmenting a capture, but the policies in
-- 0014 only admit robbie_app. Rather than widen those, the worker gets its own INSERT policy
-- keyed on the tenant scope of the job it is currently processing — the same shape as
-- migration 0007, and for the same reason: the worker acts within one job's scope, never
-- across tenants.

CREATE POLICY ai_jobs_worker_insert ON ai_jobs FOR INSERT TO robbie_worker
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id));

-- Reading back what it enqueued, for idempotent re-indexing.
CREATE POLICY ai_jobs_worker_read ON ai_jobs FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));

-- Re-indexing replaces segments, so their embeddings must go with them: a vector left behind
-- would point at a segment id that no longer exists.
CREATE POLICY segment_embeddings_worker_delete ON segment_embeddings FOR DELETE TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY segment_embeddings_worker_read ON segment_embeddings FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));

GRANT SELECT ON model_endpoints TO robbie_worker;
