-- A completion is applied only while its lease holds.
--
-- Until now the server resolved a job's lease once, when a completion arrived
-- (resolve_leased_job), and then applied the result over one or more later transactions. A lease
-- that expired in between, or a job reclassified in between (migration 0025), did not stop those
-- writes: extraction, for one, reads the source's sensitivity in one transaction and proposes
-- claims at that level in others.
--
-- hold_job_lease is called first in every transaction that writes a completion's result or
-- records its outcome (finish_ai_job). It succeeds only while the job is still leased to this
-- service principal, in the same attempt the completion was resolved for, and the lease has not
-- expired; and it takes a share lock on the job row until the transaction ends. The attempt is
-- what tells a stale completion from a current one: a lease that expired and was taken again,
-- even by the same worker, counts a new attempt (lease_ai_jobs). So:
--   - a lease that has expired, or a job taken back, stops the next write instead of letting it
--     through;
--   - anything that takes ai_jobs in a conflicting mode (0025's EXCLUSIVE lock, an UPDATE of the
--     row) waits for the write in progress, and the write that follows it re-checks.
-- An earlier draft of this migration took no attempt. Dropped if present, so a database that
-- ran that draft (only development databases did; it was never released) ends up identical.
DROP FUNCTION IF EXISTS hold_job_lease(uuid, uuid);

CREATE OR REPLACE FUNCTION hold_job_lease(
  p_job_id               uuid,
  p_service_principal_id uuid,
  p_attempt              integer
) RETURNS boolean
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
     AND j.attempts = p_attempt
     AND w.service_principal_id = p_service_principal_id
     FOR SHARE OF j;
  RETURN FOUND;
END;
$$;

REVOKE EXECUTE ON FUNCTION hold_job_lease(uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hold_job_lease(uuid, uuid, integer) TO robbie_app;
