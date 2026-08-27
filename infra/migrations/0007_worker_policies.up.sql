-- 0007 — policies for brain-worker's derived writes.
--
-- The problem this solves: brain-worker processes a job under that job's organization and
-- space context, but with NO user — because it is not acting as a person. Spec §3.4 is
-- explicit that background and model-driven work produces proposals rather than inheriting a
-- human's authority, so having the worker impersonate the capturing user was not an option:
-- it would have made every derived row indistinguishable from something the user wrote, and
-- it would have handed a background process that user's full permissions.
--
-- Under 0005's policies, app_current_user_id() is NULL for the worker, has_space_permission()
-- returns false, and every write is refused. Correct, and unhelpful.
--
-- So the worker gets its own policies, granted TO robbie_worker only, keyed on the tenant
-- context of the job it leased rather than on a user's role. The isolation property that
-- matters is preserved exactly: the worker can only touch the organization and space of the
-- job it holds. What it loses is any ability to act as a particular person.
--
-- These cover derived, reconstructible artifacts (§3.9) plus the ingest state machine.
-- The worker gets no INSERT on `evidence` and no DELETE on `evidence_versions`: it may
-- describe evidence, never author or destroy it.

CREATE OR REPLACE FUNCTION app_worker_in_job_scope(p_organization_id uuid, p_space_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_organization_id = app_current_organization_id()
     AND p_space_id = ANY (app_current_space_ids());
$$;

REVOKE EXECUTE ON FUNCTION app_worker_in_job_scope(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_worker_in_job_scope(uuid, uuid) TO robbie_worker;

-- Read the evidence it was asked to process, and advance its ingest state (§11.1).
CREATE POLICY evidence_worker_read ON evidence FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY evidence_worker_update ON evidence FOR UPDATE TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id))
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id));

-- Read the captured content. No INSERT and no UPDATE: the worker never rewrites what a
-- person captured, it only derives from it.
CREATE POLICY evidence_versions_worker_read ON evidence_versions FOR SELECT TO robbie_worker
  USING (
    EXISTS (
      SELECT 1 FROM evidence e
      WHERE e.id = evidence_versions.evidence_id
        AND app_worker_in_job_scope(e.organization_id, e.space_id)
    )
  );

CREATE POLICY documents_worker_read ON documents FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY documents_worker_insert ON documents FOR INSERT TO robbie_worker
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id));

-- Segments are derived index material and are always reconstructible from evidence (§3.9),
-- which is why the worker may delete them: re-indexing replaces them wholesale.
CREATE POLICY segments_worker_read ON document_segments FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY segments_worker_insert ON document_segments FOR INSERT TO robbie_worker
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY segments_worker_delete ON document_segments FOR DELETE TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));

-- The worker records what it did, like every other actor (§19.2).
CREATE POLICY audit_worker_insert ON audit_entries FOR INSERT TO robbie_worker
  WITH CHECK (organization_id = app_current_organization_id());

-- Derived events (capture.indexed and friends) so clients see ingest progress over the
-- change stream (§11.1, §17.2).
CREATE POLICY events_worker_insert ON events FOR INSERT TO robbie_worker
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id));
CREATE POLICY events_worker_read ON events FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));
