-- A completion is applied only while its lease holds.
--
-- Until now the server resolved a job's lease once, when a completion arrived
-- (resolve_leased_job), and then applied the result over one or more later transactions. A lease
-- that expired in between, or a job reclassified in between (migration 0025), did not stop those
-- writes: extraction, for one, reads the source's sensitivity in one transaction and proposes
-- claims at that level in others.
--
-- hold_job_lease is called first in every transaction that writes a completion's result. It
-- succeeds only while the job is still leased to this service principal and the lease has not
-- expired, and it takes a share lock on the job row until the transaction ends. So:
--   - a lease that has expired, or a job taken back, stops the next write instead of letting it
--     through;
--   - anything that takes ai_jobs in a conflicting mode (0025's EXCLUSIVE lock, an UPDATE of the
--     row) waits for the write in progress, and the write that follows it re-checks.
CREATE FUNCTION hold_job_lease(p_job_id uuid, p_service_principal_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM 1
    FROM ai_jobs j
    JOIN compute_workers w ON w.id = j.leased_by_worker
   WHERE j.id = p_job_id
     AND j.status = 'leased'
     AND j.lease_until > now()
     AND w.service_principal_id = p_service_principal_id
     FOR SHARE OF j;
  RETURN FOUND;
END;
$$;

REVOKE EXECUTE ON FUNCTION hold_job_lease(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hold_job_lease(uuid, uuid) TO robbie_app;
