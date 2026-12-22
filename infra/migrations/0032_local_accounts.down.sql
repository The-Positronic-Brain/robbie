-- Reverts 0032.
--
-- What does not come back or does not go away:
--   * Passwords, setup codes and sessions are dropped, and with them the usernames. The accounts
--     themselves stay, with their spaces and everything in them; after migrating up again
--     `pnpm admin:recover --user-id` gives one a username and a setup code.
--   * Organization owners and admins reach every space of their organization again, personal ones
--     included. That is what 0005 does. Do not run this on an installation other people use.
--   * The explicit owners written for spaces that had none stay: they name people who reach those
--     spaces anyway under the old rule.
--   * A disabled account works again, because the column that said otherwise is gone. Revoking its
--     devices first is the way to keep one out.
--   * It refuses to run while two spaces hold the same recording. The old key has room for one of
--     them, and the other space's evidence would lose its audio. Delete the extra notes and their
--     rows in `objects` first, or restore a backup from before 0032.

DO $$
DECLARE
  v_count bigint;
BEGIN
  -- As in the up migration: bound by policies, the check below would count nothing.
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role "%" must be a superuser or have BYPASSRLS', current_user;
  END IF;
  SELECT count(*) INTO v_count
    FROM (SELECT 1 FROM objects GROUP BY content_hash HAVING count(*) > 1) AS shared;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% stored object(s) exist in more than one space, and the schema before 0032 can keep only one copy of each; nothing was changed', v_count
      USING HINT = 'Reverting would make the other recordings unreadable. See the top of 0032_local_accounts.down.sql.';
  END IF;
END
$$;

DROP TRIGGER evidence_versions_object_exists ON evidence_versions;
DROP FUNCTION evidence_versions_object_exists();
ALTER TABLE objects DROP CONSTRAINT objects_pkey;
ALTER TABLE objects ADD PRIMARY KEY (content_hash);
ALTER TABLE evidence_versions ADD CONSTRAINT evidence_versions_content_hash_fkey
  FOREIGN KEY (content_hash) REFERENCES objects(content_hash);

-- The oldest wins. What is lost is only the memory of a retry already answered.
DELETE FROM idempotency_keys k USING idempotency_keys older
 WHERE older.organization_id = k.organization_id
   AND older.client_command_id = k.client_command_id
   AND (older.created_at, older.space_id) < (k.created_at, k.space_id);
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (organization_id, client_command_id);

DROP POLICY aggregate_versions_read ON aggregate_versions;
DROP POLICY aggregate_versions_insert ON aggregate_versions;
DROP POLICY aggregate_versions_update ON aggregate_versions;
DROP POLICY aggregate_versions_worker_read ON aggregate_versions;
ALTER TABLE aggregate_versions DROP COLUMN space_id;
CREATE POLICY aggregate_versions_all ON aggregate_versions FOR ALL
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

DROP POLICY auth_identities_self ON auth_identities;
CREATE POLICY auth_identities_self ON auth_identities FOR ALL
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

DROP POLICY org_memberships_own ON organization_memberships;
CREATE POLICY org_memberships_visible ON organization_memberships FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND EXISTS (
    SELECT 1 FROM organization_memberships me
    WHERE me.organization_id = organization_memberships.organization_id
      AND me.user_id = app_current_user_id()
  )
);
DROP POLICY users_self ON users;
CREATE POLICY users_self_and_co_members ON users FOR SELECT USING (
  id = app_current_user_id()
  OR EXISTS (
    SELECT 1 FROM organization_memberships me
    JOIN organization_memberships them ON them.organization_id = me.organization_id
    WHERE me.user_id = app_current_user_id()
      AND me.organization_id = app_current_organization_id()
      AND them.user_id = users.id
  )
);

DROP POLICY context_items_read ON context_items;
CREATE POLICY context_items_read ON context_items FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
DROP POLICY context_compilations_read ON context_compilations;
CREATE POLICY context_compilations_read ON context_compilations FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
DROP POLICY context_requests_read ON context_requests;
CREATE POLICY context_requests_read ON context_requests FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);

DROP POLICY outbox_tenant_read ON outbox_jobs;
CREATE POLICY outbox_tenant_read ON outbox_jobs FOR SELECT
  TO robbie_app
  USING (organization_id = app_current_organization_id());

DROP POLICY audit_worker_insert ON audit_entries;
CREATE POLICY audit_worker_insert ON audit_entries FOR INSERT TO robbie_worker
  WITH CHECK (organization_id = app_current_organization_id());
DROP POLICY audit_insert ON audit_entries;
CREATE POLICY audit_insert ON audit_entries FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
);
DROP POLICY audit_read ON audit_entries;
CREATE POLICY audit_read ON audit_entries FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND (space_id IS NULL OR has_space_permission(app_current_user_id(), space_id, 'read'))
);

DROP POLICY notifications_update ON notifications;
CREATE POLICY notifications_update ON notifications FOR UPDATE
  USING (user_id = app_current_user_id() AND organization_id = app_current_organization_id())
  WITH CHECK (user_id = app_current_user_id() AND organization_id = app_current_organization_id());
DROP POLICY notifications_read ON notifications;
CREATE POLICY notifications_read ON notifications FOR SELECT
  USING (user_id = app_current_user_id() AND organization_id = app_current_organization_id());

DROP TRIGGER grants_respect_personal_spaces ON grants;
DROP TRIGGER spaces_identity_is_fixed ON spaces;
DROP TRIGGER users_leave_an_admin ON users;
DROP TRIGGER organization_keeps_an_admin ON organization_memberships;
DROP TRIGGER spaces_start_with_an_owner ON spaces;
DROP TRIGGER space_keeps_an_owner ON space_memberships;
DROP TRIGGER space_memberships_integrity ON space_memberships;

-- The functions of 0005, 0006, 0011, 0016, 0018, 0020, 0021 and 0024, as they were.

CREATE OR REPLACE FUNCTION resolve_auth_identity(p_issuer text, p_subject text)
RETURNS TABLE (user_id uuid, display_name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.display_name, u.email::text
  FROM auth_identities ai
  JOIN users u ON u.id = ai.user_id
  WHERE ai.issuer = p_issuer
    AND ai.subject = p_subject
    AND u.deleted_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION list_user_organizations(p_user_id uuid)
RETURNS TABLE (
  id uuid,
  slug text,
  name text,
  kind text,
  role text,
  created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT o.id, o.slug, o.name, o.kind, om.role, o.created_at
  FROM organizations o
  JOIN organization_memberships om ON om.organization_id = o.id
  WHERE om.user_id = p_user_id
    AND o.deleted_at IS NULL
  ORDER BY o.created_at;
$$;

CREATE OR REPLACE FUNCTION list_user_spaces(p_user_id uuid, p_organization_id uuid)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  slug text,
  name text,
  kind text,
  role text,
  created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.organization_id, s.slug, s.name, s.kind,
         COALESCE(
           sm.role,
           -- Organization owners/admins reach every space in the org (§7.4); surface that as
           -- an owner-equivalent role rather than inventing a separate concept.
           CASE WHEN om.role IN ('owner', 'admin') THEN 'owner' END
         ) AS role,
         s.created_at
  FROM spaces s
  JOIN organization_memberships om
    ON om.organization_id = s.organization_id AND om.user_id = p_user_id
  LEFT JOIN space_memberships sm
    ON sm.space_id = s.id AND sm.user_id = p_user_id
  WHERE s.organization_id = p_organization_id
    AND s.deleted_at IS NULL
    AND (sm.role IS NOT NULL OR om.role IN ('owner', 'admin'))
  ORDER BY s.created_at;
$$;

CREATE OR REPLACE FUNCTION resolve_user_device(p_user_id uuid, p_device_id uuid)
RETURNS TABLE (id uuid, name text, platform text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT d.id, d.name, d.platform
  FROM devices d
  WHERE d.id = p_device_id
    AND d.user_id = p_user_id
    AND d.revoked_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION has_space_permission(
  p_user_id     uuid,
  p_space_id    uuid,
  p_permission  text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (
      SELECT app_space_role_level(sm.role) >= app_permission_level(p_permission)
      FROM space_memberships sm
      WHERE sm.space_id = p_space_id AND sm.user_id = p_user_id
    ),
    false
  )
  OR EXISTS (
    -- Organization owners and admins reach every space in their own organization (§7.4).
    SELECT 1
    FROM spaces s
    JOIN organization_memberships om ON om.organization_id = s.organization_id
    WHERE s.id = p_space_id
      AND om.user_id = p_user_id
      AND om.role IN ('owner', 'admin')
  )
  OR EXISTS (
    -- Narrow, temporary permissions layered on top of roles (§7.4).
    SELECT 1
    FROM grants g
    WHERE g.space_id = p_space_id
      AND g.subject_type = 'user'
      AND g.subject_id = p_user_id
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND app_permission_level(g.permission) >= app_permission_level(p_permission)
  );
$$;

CREATE OR REPLACE FUNCTION has_space_permission_sp(
  p_service_principal_id uuid,
  p_space_id             uuid,
  p_permission           text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM grants g
    JOIN service_principals sp ON sp.id = g.subject_id
    JOIN spaces s ON s.id = p_space_id
    WHERE g.subject_type = 'service_principal'
      AND g.subject_id = p_service_principal_id
      AND g.space_id = p_space_id
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND sp.revoked_at IS NULL
      -- The principal and the space must belong to the same organization. Without this a
      -- grant row naming a foreign space would cross the tenancy boundary.
      AND sp.organization_id = s.organization_id
      AND app_permission_level(g.permission) >= app_permission_level(p_permission)
  );
$$;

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

CREATE OR REPLACE FUNCTION enroll_device(
  p_code_hash      text,
  p_name           text,
  p_platform       text,
  p_public_key     text,
  p_key_algorithm  text
) RETURNS TABLE (device_id uuid, user_id uuid, organization_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_enrollment device_enrollments%ROWTYPE;
  v_device_id  uuid;
BEGIN
  UPDATE device_enrollments e
     SET consumed_at = now()
   WHERE e.code_hash = p_code_hash
     AND e.consumed_at IS NULL
     AND e.expires_at > now()
  RETURNING e.* INTO v_enrollment;

  IF v_enrollment.id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO devices (user_id, name, platform, public_key, key_algorithm, enrolled_at,
                       last_seen_at)
  VALUES (v_enrollment.user_id, p_name, p_platform, p_public_key, p_key_algorithm, now(), now())
  RETURNING id INTO v_device_id;

  UPDATE device_enrollments SET device_id = v_device_id WHERE id = v_enrollment.id;

  RETURN QUERY SELECT v_device_id, v_enrollment.user_id, v_enrollment.organization_id;
END;
$$;

CREATE OR REPLACE FUNCTION issue_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text,
  p_ttl_seconds integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ok boolean;
BEGIN
  SELECT true INTO v_ok
  FROM devices d
  WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;

  IF v_ok IS NOT TRUE THEN
    RETURN false;
  END IF;

  -- Housekeeping on the way past: this table is write-heavy and read-once, and a periodic job
  -- to clear it would be a moving part whose only purpose is deleting rows nobody can read.
  DELETE FROM device_challenges WHERE expires_at < now() - interval '1 hour';

  INSERT INTO device_challenges (device_id, nonce_hash, expires_at)
  VALUES (p_device_id, p_nonce_hash, now() + make_interval(secs => p_ttl_seconds));

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION redeem_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text
) RETURNS TABLE (user_id uuid, public_key text, key_algorithm text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_challenge_id uuid;
BEGIN
  UPDATE device_challenges c
     SET consumed_at = now()
   WHERE c.device_id = p_device_id
     AND c.nonce_hash = p_nonce_hash
     AND c.consumed_at IS NULL
     AND c.expires_at > now()
  RETURNING c.id INTO v_challenge_id;

  IF v_challenge_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT d.user_id, d.public_key, d.key_algorithm
    FROM devices d
    WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION resolve_device_session(p_device_id uuid)
RETURNS TABLE (user_id uuid, issuer text, subject text, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, ai.issuer, ai.subject,
         (SELECT e.organization_id FROM device_enrollments e
           WHERE e.device_id = d.id ORDER BY e.created_at DESC LIMIT 1)
  FROM devices d
  JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL
  JOIN auth_identities ai ON ai.user_id = u.id
  WHERE d.id = p_device_id
    AND d.revoked_at IS NULL
  ORDER BY ai.created_at
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION notify_user(
  p_organization_id   uuid,
  p_space_id          uuid,
  p_user_id           uuid,
  p_kind              text,
  p_priority          text,
  p_title             text,
  p_body              text,
  p_subject_type      text,
  p_subject_id        uuid,
  p_dedupe_key        text,
  p_interrupt         boolean,
  p_interrupt_reason  text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM 1 FROM organization_memberships om
   WHERE om.organization_id = p_organization_id AND om.user_id = p_user_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_space_id IS NOT NULL
     AND NOT has_space_permission(p_user_id, p_space_id, 'read') THEN
    RETURN NULL;
  END IF;

  INSERT INTO notifications (organization_id, space_id, user_id, kind, priority, title, body,
                             subject_type, subject_id, dedupe_key, interrupt, interrupt_reason)
  VALUES (p_organization_id, p_space_id, p_user_id, p_kind, p_priority, p_title, p_body,
          p_subject_type, p_subject_id, p_dedupe_key, p_interrupt, p_interrupt_reason)
  ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION attention_state(p_user_id uuid)
RETURNS TABLE (
  quiet_from                  time,
  quiet_to                    time,
  time_zone                   text,
  max_interruptions_per_hour  integer,
  min_priority                text,
  urgent_overrides_quiet      boolean,
  interruptions_last_hour     integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    p.quiet_from,
    p.quiet_to,
    COALESCE(p.time_zone, 'UTC'),
    COALESCE(p.max_interruptions_per_hour, 4),
    COALESCE(p.min_priority, 'normal'),
    COALESCE(p.urgent_overrides_quiet, true),
    (SELECT count(*)::integer FROM notifications n
      WHERE n.user_id = p_user_id
        AND n.interrupt
        AND n.created_at > now() - interval '1 hour')
  FROM (SELECT p_user_id AS user_id) AS me
  LEFT JOIN attention_preferences p ON p.user_id = me.user_id;
$$;

CREATE OR REPLACE FUNCTION resolve_object_space(
  p_user_id         uuid,
  p_organization_id uuid,
  p_object_type     text,
  p_object_id       uuid
) RETURNS TABLE (space_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- An explicit CASE per type rather than dynamic SQL over a caller-supplied table name:
  -- this function is SECURITY DEFINER, and a table name interpolated into a query here would
  -- be a privilege-escalation primitive.
  RETURN QUERY
  SELECT s.space_id
  FROM (
    SELECT m.space_id, m.organization_id FROM missions m
      WHERE p_object_type = 'mission' AND m.id = p_object_id AND m.deleted_at IS NULL
    UNION ALL
    SELECT c.space_id, c.organization_id FROM claims c
      WHERE p_object_type = 'claim' AND c.id = p_object_id AND c.deleted_at IS NULL
    UNION ALL
    SELECT o.space_id, o.organization_id FROM open_loops o
      WHERE p_object_type = 'open_loop' AND o.id = p_object_id AND o.deleted_at IS NULL
    UNION ALL
    SELECT x.space_id, x.organization_id FROM claim_contradictions x
      WHERE p_object_type = 'contradiction' AND x.id = p_object_id
    UNION ALL
    SELECT d.space_id, d.organization_id FROM decisions d
      WHERE p_object_type = 'decision' AND d.id = p_object_id AND d.deleted_at IS NULL
    UNION ALL
    SELECT u.space_id, u.organization_id FROM upload_sessions u
      WHERE p_object_type = 'upload_session' AND u.id = p_object_id
    UNION ALL
    SELECT e.space_id, e.organization_id FROM evidence e
      WHERE p_object_type = 'evidence' AND e.id = p_object_id AND e.deleted_at IS NULL
  ) s
  WHERE s.organization_id = p_organization_id
    -- The caller must already be able to reach the space. Without this the function would
    -- report the location of any object in the installation.
    AND s.space_id IN (SELECT id FROM list_user_spaces(p_user_id, p_organization_id));
END;
$$;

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

DROP FUNCTION leave_space(uuid);
DROP FUNCTION remove_space_member(uuid, uuid);
DROP FUNCTION set_space_member_role(uuid, uuid, text);
DROP FUNCTION add_space_member(uuid, uuid, text);
DROP FUNCTION list_space_members(uuid);
DROP FUNCTION rename_space(uuid, text);
DROP FUNCTION create_space(text, text);
DROP FUNCTION list_people();
DROP FUNCTION admin_issue_setup_code(uuid, text, integer);
DROP FUNCTION admin_set_person_disabled(uuid, boolean);
DROP FUNCTION admin_set_person_role(uuid, text);
DROP FUNCTION admin_rename_person(uuid, text);
DROP FUNCTION admin_create_person(text, text, text, text, integer);
DROP FUNCTION admin_list_people();
DROP FUNCTION change_local_password(text, text, uuid);
DROP FUNCTION redeem_setup_code(text, text, text, integer, integer);
DROP FUNCTION revoke_local_session(uuid);
DROP FUNCTION resolve_local_session(text);
DROP FUNCTION open_local_session(uuid, text, text, integer, integer);
DROP FUNCTION local_login_lookup(text);
DROP FUNCTION app_end_space_access(uuid, uuid);
DROP FUNCTION app_require_another_owner(uuid, uuid);
DROP FUNCTION app_lock_space(uuid, boolean);
DROP FUNCTION app_audit_own_account(uuid, text);
DROP FUNCTION app_new_person(uuid, uuid, text, text, text, text, integer);
DROP FUNCTION app_new_setup_code(uuid, uuid, text, integer);
DROP FUNCTION app_new_space(uuid, uuid, text, text);
DROP FUNCTION app_audit(uuid, uuid, uuid, text, text, uuid, jsonb);
DROP FUNCTION app_require_authority_over(uuid);
DROP FUNCTION app_require_admin();
DROP FUNCTION app_require_member();
DROP FUNCTION app_organization_role_rank(text);
DROP FUNCTION app_can_read_every_space(uuid[]);
DROP FUNCTION app_is_organization_admin();
DROP FUNCTION realtime_scope(uuid, uuid, uuid[], uuid, uuid);
DROP FUNCTION finish_ai_job(uuid, uuid, integer, boolean, boolean, text, text, text, text, integer, jsonb);
DROP FUNCTION grants_respect_personal_spaces();
DROP FUNCTION spaces_identity_is_fixed();
DROP FUNCTION organization_keeps_an_admin();
DROP FUNCTION app_organization_has_admin(uuid);
DROP FUNCTION space_keeps_an_owner();
DROP FUNCTION app_space_has_owner(uuid, uuid);
DROP FUNCTION space_memberships_integrity();
DROP FUNCTION app_user_space_level(uuid, uuid);
DROP FUNCTION app_grant_level(text);

REVOKE EXECUTE ON FUNCTION finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer,
                                         jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer,
                                        jsonb) TO robbie_app;
ALTER FUNCTION resolve_service_principal(text) SET search_path = pg_catalog, public;
ALTER FUNCTION register_compute_worker(uuid, text, jsonb, text, text)
  SET search_path = pg_catalog, public;
ALTER FUNCTION worker_heartbeat(uuid, uuid) SET search_path = pg_catalog, public;
ALTER FUNCTION touch_device_token(uuid) SET search_path = pg_catalog, public;

ALTER TABLE service_principals DROP CONSTRAINT service_principals_compute_worker_kind;
ALTER TABLE service_principals DROP COLUMN is_compute_worker;
REVOKE SELECT (id, organization_id, name, kind, client_id, capabilities, max_sensitivity,
               created_at, revoked_at)
  ON service_principals FROM robbie_app, robbie_worker;
GRANT SELECT ON service_principals TO robbie_app, robbie_worker;

DROP TABLE local_sessions;
DROP TABLE local_setup_codes;
DROP TABLE local_credentials;
DROP INDEX users_username;
ALTER TABLE users DROP COLUMN disabled_at, DROP COLUMN username;
