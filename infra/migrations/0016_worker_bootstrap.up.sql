-- 0016 — bootstrap resolvers for the compute worker protocol.
--
-- The same chicken-and-egg as migrations 0006 and 0012, in a third place. Authenticating a
-- client credential, registering a worker and leasing a job all happen BEFORE any tenant
-- context exists — indeed, resolving the tenant is what they are for. Running them in a
-- context-less transaction returns nothing, because FORCE RLS denies by default.
--
-- Leasing has an additional wrinkle: the queue is organization-wide and a job's space is not
-- known until it has been claimed, so the lease cannot be expressed as a space-scoped query
-- at all.
--
-- Each function below answers exactly one question and is constrained to the caller's own
-- service principal. None of them can be used to enumerate: a client id that does not exist
-- and one belonging to someone else both return no rows.

-- Client credentials → principal. Constrained to the exact client_id, so it cannot list
-- principals or be turned into a directory.
CREATE OR REPLACE FUNCTION resolve_service_principal(p_client_id text)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  secret_hash text,
  capabilities jsonb,
  max_sensitivity text,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT sp.id, sp.organization_id, sp.secret_hash, sp.capabilities, sp.max_sensitivity,
         sp.revoked_at
  FROM service_principals sp
  WHERE sp.client_id = p_client_id;
$$;

-- Register a worker process, returning its id. The caller has already been authenticated;
-- organization and ceiling are taken from the principal, never from the request.
CREATE OR REPLACE FUNCTION register_compute_worker(
  p_service_principal_id uuid,
  p_name                 text,
  p_capabilities         jsonb,
  p_sensitivity_ceiling  text,
  p_version              text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_ceiling text;
  v_id uuid;
BEGIN
  SELECT sp.organization_id, sp.max_sensitivity INTO v_org, v_ceiling
  FROM service_principals sp
  WHERE sp.id = p_service_principal_id AND sp.revoked_at IS NULL;

  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  -- Clamp here as well as in the application. §15.2's routing rule is only trustworthy if a
  -- worker cannot raise its own ceiling, and defence in depth (§8.1) means asserting it at
  -- both layers rather than trusting the caller to have done it.
  IF array_position(ARRAY['public','internal','confidential','secret'], p_sensitivity_ceiling)
     > array_position(ARRAY['public','internal','confidential','secret'], v_ceiling) THEN
    p_sensitivity_ceiling := v_ceiling;
  END IF;

  INSERT INTO compute_workers (service_principal_id, organization_id, name, capabilities,
                               sensitivity_ceiling, version)
  VALUES (p_service_principal_id, v_org, p_name, p_capabilities, p_sensitivity_ceiling,
          p_version)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION worker_heartbeat(p_worker_id uuid, p_service_principal_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE compute_workers
  SET last_heartbeat_at = now()
  WHERE id = p_worker_id
    AND service_principal_id = p_service_principal_id
    AND revoked_at IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

/**
 * Lease AI jobs (§15.3, §15.4).
 *
 * Three filters, all enforced here rather than taken from the request:
 *   1. the job's organization must match the worker's principal — §15.3, a worker registered
 *      by one organization never processes another's memory;
 *   2. the job's required capability must be one this worker actually registered with;
 *   3. the job's sensitivity must not exceed the worker's clamped ceiling — §15.2.
 */
CREATE OR REPLACE FUNCTION lease_ai_jobs(
  p_worker_id            uuid,
  p_service_principal_id uuid,
  p_capabilities         text[],
  p_max_jobs             integer,
  p_lease_seconds        integer
) RETURNS TABLE (
  id uuid,
  job_type text,
  payload jsonb,
  lease_until timestamptz,
  attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_ceiling text;
  v_registered jsonb;
  v_allowed text[];
  v_capabilities text[];
BEGIN
  SELECT w.organization_id, w.sensitivity_ceiling, w.capabilities
    INTO v_org, v_ceiling, v_registered
  FROM compute_workers w
  WHERE w.id = p_worker_id
    AND w.service_principal_id = p_service_principal_id
    AND w.revoked_at IS NULL;

  IF v_org IS NULL THEN
    RETURN;
  END IF;

  -- What it registered with, intersected with what it is asking for now.
  SELECT array_agg(c) INTO v_capabilities
  FROM unnest(p_capabilities) AS c
  WHERE v_registered ? c;

  IF v_capabilities IS NULL OR array_length(v_capabilities, 1) IS NULL THEN
    RETURN;
  END IF;

  v_allowed := (ARRAY['public','internal','confidential','secret'])
                 [1:array_position(ARRAY['public','internal','confidential','secret'], v_ceiling)];

  RETURN QUERY
  WITH claimable AS (
    SELECT j.id FROM ai_jobs j
    WHERE j.organization_id = v_org
      AND j.required_capability = ANY(v_capabilities)
      AND j.sensitivity = ANY(v_allowed)
      AND j.run_after <= now()
      AND (j.status = 'pending' OR (j.status = 'leased' AND j.lease_until < now()))
    ORDER BY j.priority DESC, j.run_after
    FOR UPDATE SKIP LOCKED
    LIMIT p_max_jobs
  )
  UPDATE ai_jobs j
  SET status = 'leased',
      leased_by_worker = p_worker_id,
      leased_at = now(),
      lease_until = now() + make_interval(secs => p_lease_seconds::double precision),
      attempts = j.attempts + 1,
      updated_at = now()
  FROM claimable c
  WHERE j.id = c.id
  RETURNING j.id, j.job_type, j.payload, j.lease_until, j.attempts;
END;
$$;

/** The job a worker currently holds a lease on. No lease, expired, or someone else's → none. */
CREATE OR REPLACE FUNCTION resolve_leased_job(
  p_job_id               uuid,
  p_service_principal_id uuid,
  p_require_unexpired    boolean
) RETURNS TABLE (
  id uuid,
  organization_id uuid,
  space_id uuid,
  job_type text,
  payload jsonb,
  attempts integer,
  leased_by_worker uuid
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT j.id, j.organization_id, j.space_id, j.job_type, j.payload, j.attempts,
         j.leased_by_worker
  FROM ai_jobs j
  JOIN compute_workers w ON w.id = j.leased_by_worker
  WHERE j.id = p_job_id
    AND j.status = 'leased'
    AND w.service_principal_id = p_service_principal_id
    AND (NOT p_require_unexpired OR j.lease_until > now());
$$;

/** Record the outcome of an attempt. Called after the result has been validated and applied. */
CREATE OR REPLACE FUNCTION finish_ai_job(
  p_job_id        uuid,
  p_succeeded     boolean,
  p_retryable     boolean,
  p_error_code    text,
  p_error_message text,
  p_model_id      text,
  p_prompt_version text,
  p_duration_ms   integer,
  p_result        jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_attempt integer;
  v_worker uuid;
BEGIN
  SELECT organization_id, attempts, leased_by_worker INTO v_org, v_attempt, v_worker
  FROM ai_jobs WHERE id = p_job_id;

  IF v_org IS NULL THEN
    RETURN;
  END IF;

  IF p_succeeded THEN
    UPDATE ai_jobs
    SET status = 'succeeded', completed_at = now(), updated_at = now(),
        lease_until = NULL, last_error = NULL
    WHERE id = p_job_id;
  ELSE
    UPDATE ai_jobs
    SET status = CASE WHEN p_retryable AND attempts < max_attempts THEN 'pending' ELSE 'dead' END,
        last_error = left(p_error_message, 2000),
        lease_until = NULL,
        run_after = now() + make_interval(
          secs => least(300, power(2, attempts))::double precision),
        updated_at = now()
    WHERE id = p_job_id;
  END IF;

  INSERT INTO ai_job_attempts (ai_job_id, organization_id, attempt, worker_id, model_id,
                               prompt_version, outcome, error_code, error_message,
                               duration_ms, result)
  VALUES (p_job_id, v_org, v_attempt, v_worker, p_model_id, p_prompt_version,
          CASE WHEN p_succeeded THEN 'succeeded' ELSE 'failed' END,
          p_error_code, p_error_message, p_duration_ms, p_result)
  ON CONFLICT (ai_job_id, attempt) DO NOTHING;
END;
$$;

REVOKE EXECUTE ON FUNCTION resolve_service_principal(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION register_compute_worker(uuid, text, jsonb, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION worker_heartbeat(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION lease_ai_jobs(uuid, uuid, text[], integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION resolve_leased_job(uuid, uuid, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION resolve_service_principal(text) TO robbie_app;
GRANT EXECUTE ON FUNCTION register_compute_worker(uuid, text, jsonb, text, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION worker_heartbeat(uuid, uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION lease_ai_jobs(uuid, uuid, text[], integer, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION resolve_leased_job(uuid, uuid, boolean) TO robbie_app;
GRANT EXECUTE ON FUNCTION finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer, jsonb) TO robbie_app;
