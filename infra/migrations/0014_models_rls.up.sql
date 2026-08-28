-- 0014 — RLS for the model, job and evaluation tables (spec §8).
--
-- The interesting case is ai_jobs, which needs two different access patterns:
--
--   robbie_app    — enqueues and reads jobs inside a tenant scope, like everything else.
--   robbie_worker — is not involved here at all. AI jobs are leased over HTTP by a process
--                   with no database credentials, so the lease query runs as robbie_app on
--                   behalf of an authenticated service principal.
--
-- That last point is what keeps §2.5 true: the external worker never touches PostgreSQL, so
-- there is no worker-facing policy to get wrong.

ALTER TABLE ai_jobs            ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_jobs            FORCE  ROW LEVEL SECURITY;
ALTER TABLE ai_job_attempts    ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_job_attempts    FORCE  ROW LEVEL SECURITY;
ALTER TABLE segment_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE segment_embeddings FORCE  ROW LEVEL SECURITY;
ALTER TABLE evaluation_cases   ENABLE ROW LEVEL SECURITY;
ALTER TABLE evaluation_cases   FORCE  ROW LEVEL SECURITY;
ALTER TABLE evaluation_runs    ENABLE ROW LEVEL SECURITY;
ALTER TABLE evaluation_runs    FORCE  ROW LEVEL SECURITY;
ALTER TABLE compute_workers    ENABLE ROW LEVEL SECURITY;
ALTER TABLE compute_workers    FORCE  ROW LEVEL SECURITY;

CREATE POLICY ai_jobs_read ON ai_jobs FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY ai_jobs_insert ON ai_jobs FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY ai_jobs_update ON ai_jobs FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

-- Attempts inherit scope from their job, which is itself filtered.
CREATE POLICY ai_job_attempts_read ON ai_job_attempts FOR SELECT USING (
  EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ai_job_attempts.ai_job_id)
);
CREATE POLICY ai_job_attempts_insert ON ai_job_attempts FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ai_job_attempts.ai_job_id)
);

-- §8.4 names embeddings explicitly: leaking a vector leaks content even though no text column
-- was selected, because a nearest-neighbour probe reconstructs meaning.
CREATE POLICY segment_embeddings_read ON segment_embeddings FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY segment_embeddings_insert ON segment_embeddings FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY segment_embeddings_delete ON segment_embeddings FOR DELETE USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY evaluation_cases_read ON evaluation_cases FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY evaluation_cases_insert ON evaluation_cases FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY evaluation_cases_delete ON evaluation_cases FOR DELETE USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

-- Runs are organization-wide rather than space-scoped: a benchmark spans the spaces its cases
-- name, so there is no single space to attribute the run to.
CREATE POLICY evaluation_runs_read ON evaluation_runs FOR SELECT USING (
  organization_id = app_current_organization_id()
);
CREATE POLICY evaluation_runs_insert ON evaluation_runs FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
);

CREATE POLICY compute_workers_read ON compute_workers FOR SELECT USING (
  organization_id = app_current_organization_id()
);
CREATE POLICY compute_workers_insert ON compute_workers FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
);
CREATE POLICY compute_workers_update ON compute_workers FOR UPDATE
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

-- model_endpoints and prompt_templates are installation configuration, not tenant data. They
-- are readable by the runtime roles and writable only by the migrator, because a tenant that
-- could add a model endpoint could point inference at a server it controls (§19.1, exfiltration
-- via a malicious endpoint).
GRANT SELECT ON model_endpoints, prompt_templates TO robbie_app, robbie_worker;
REVOKE INSERT, UPDATE, DELETE ON model_endpoints FROM robbie_app, robbie_worker;
REVOKE INSERT, UPDATE, DELETE ON prompt_templates FROM robbie_app, robbie_worker;
-- Health is the one field the runtime must be able to write, from its own probes.
GRANT UPDATE (health, last_health_check_at) ON model_endpoints TO robbie_app;
