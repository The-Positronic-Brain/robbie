-- 0005 — Row-Level Security (spec §8).
--
-- This is the security-critical migration. Everything above it is structure; this is what
-- makes "usuario A nunca recupera IDs, títulos, embeddings ni snippets de B" (§8.4) a
-- property of the database rather than a property of careful handler code.
--
-- Defence in depth (§8.1) puts authorization in the handlers too. RLS is the layer that still
-- holds when a handler forgets a WHERE clause — which is exactly the bug class that leaks
-- tenants in practice.

-- ---------------------------------------------------------------------------
-- Request context (spec §8.2)
-- ---------------------------------------------------------------------------
-- Set with SET LOCAL inside a transaction, so context can never outlive the transaction that
-- established it or bleed into the next request that borrows the same pooled connection.
--
-- The `true` second argument to current_setting makes a missing setting return NULL instead of
-- raising. Combined with the policies below, an unset context therefore denies everything —
-- which is the failure mode we want. A connection that forgot to set context sees no rows.

CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_current_organization_id() RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT nullif(current_setting('app.organization_id', true), '')::uuid;
$$;

-- Spec §3.6 — the explicitly requested scopes for this transaction. Retrieval filters against
-- this list, so "search everything" cannot be expressed even by accident.
CREATE OR REPLACE FUNCTION app_current_space_ids() RETURNS uuid[]
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN nullif(current_setting('app.space_ids', true), '') IS NULL THEN ARRAY[]::uuid[]
    ELSE string_to_array(current_setting('app.space_ids', true), ',')::uuid[]
  END;
$$;

CREATE OR REPLACE FUNCTION app_current_service_principal_id() RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT nullif(current_setting('app.service_principal_id', true), '')::uuid;
$$;

-- ---------------------------------------------------------------------------
-- Permission resolution (spec §7.4, §8.3)
-- ---------------------------------------------------------------------------
-- Roles are ranked so a single comparison answers "is this role sufficient".
--   1 read   — reader
--   2 write  — contributor, editor
--   3 admin  — space owner, organization owner/admin

CREATE OR REPLACE FUNCTION app_permission_level(permission text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  -- Accepts both bare verbs ('read') and the qualified form from §8.3 ('claims.read').
  SELECT CASE
    CASE
      WHEN position('.' in permission) > 0 THEN split_part(permission, '.', 2)
      ELSE permission
    END
    WHEN 'read'   THEN 1
    WHEN 'write'  THEN 2
    WHEN 'create' THEN 2
    WHEN 'update' THEN 2
    WHEN 'delete' THEN 3
    WHEN 'admin'  THEN 3
    ELSE 3  -- Unknown verbs demand the highest level: fail closed, never open.
  END;
$$;

CREATE OR REPLACE FUNCTION app_space_role_level(role text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE role
    WHEN 'reader'      THEN 1
    WHEN 'contributor' THEN 2
    WHEN 'editor'      THEN 2
    WHEN 'owner'       THEN 3
    ELSE 0
  END;
$$;

-- SECURITY DEFINER, owned by the migrator, so that evaluating a policy on `evidence` can read
-- `space_memberships` without recursing into that table's own policy. Spec §8.3 requires a
-- fixed search_path and minimum privilege; both are set here and asserted by the RLS suite.
--
-- Deliberately NOT marked FORCE-safe: the membership tables below use ENABLE (not FORCE) RLS
-- precisely so the definer can read them. robbie_app remains fully constrained on those
-- tables because it is not their owner.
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

REVOKE EXECUTE ON FUNCTION has_space_permission(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION has_space_permission(uuid, uuid, text) TO robbie_app, robbie_worker;

-- The predicate every tenant policy is built from: right organization, requested scope, and
-- an actual permission on the space.
CREATE OR REPLACE FUNCTION app_can_access_space(p_space_id uuid, p_permission text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_space_id = ANY (app_current_space_ids())
     AND has_space_permission(app_current_user_id(), p_space_id, p_permission);
$$;

REVOKE EXECUTE ON FUNCTION app_can_access_space(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_access_space(uuid, text) TO robbie_app, robbie_worker;

-- ---------------------------------------------------------------------------
-- Tenancy tables — ENABLE, not FORCE (see has_space_permission above)
-- ---------------------------------------------------------------------------
-- These are read by the SECURITY DEFINER permission function. Omitting FORCE lets the
-- migrator-owned definer resolve memberships without recursing through this very policy set.
-- robbie_app and robbie_worker are not owners, so they remain fully constrained here.

ALTER TABLE users                    ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_identities          ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations            ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams                    ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_memberships         ENABLE ROW LEVEL SECURITY;
ALTER TABLE spaces                   ENABLE ROW LEVEL SECURITY;
ALTER TABLE space_memberships        ENABLE ROW LEVEL SECURITY;
ALTER TABLE devices                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_principals       ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants                   ENABLE ROW LEVEL SECURITY;

-- A user sees themselves, and co-members of organizations they belong to. Not the directory.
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

CREATE POLICY auth_identities_self ON auth_identities FOR ALL
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

CREATE POLICY organizations_member ON organizations FOR SELECT USING (
  id = app_current_organization_id()
  AND EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.organization_id = organizations.id AND om.user_id = app_current_user_id()
  )
);

CREATE POLICY org_memberships_visible ON organization_memberships FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND EXISTS (
    SELECT 1 FROM organization_memberships me
    WHERE me.organization_id = organization_memberships.organization_id
      AND me.user_id = app_current_user_id()
  )
);

CREATE POLICY teams_in_org ON teams FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND EXISTS (
    SELECT 1 FROM organization_memberships om
    WHERE om.organization_id = teams.organization_id AND om.user_id = app_current_user_id()
  )
);

CREATE POLICY team_memberships_visible ON team_memberships FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM teams t
    JOIN organization_memberships om ON om.organization_id = t.organization_id
    WHERE t.id = team_memberships.team_id
      AND t.organization_id = app_current_organization_id()
      AND om.user_id = app_current_user_id()
  )
);

-- A space is visible when the caller holds any permission on it. Note this policy does NOT
-- require the space to be in app.space_ids: listing your spaces (GET /v1/spaces) must work
-- before you have chosen a scope. Reading the *contents* of a space is what requires scope.
CREATE POLICY spaces_permitted ON spaces FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND has_space_permission(app_current_user_id(), spaces.id, 'read')
);

CREATE POLICY space_memberships_visible ON space_memberships FOR SELECT USING (
  user_id = app_current_user_id()
  OR EXISTS (
    SELECT 1 FROM spaces s
    WHERE s.id = space_memberships.space_id
      AND s.organization_id = app_current_organization_id()
      AND has_space_permission(app_current_user_id(), s.id, 'admin')
  )
);

CREATE POLICY devices_own ON devices FOR ALL
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

CREATE POLICY service_principals_in_org ON service_principals FOR SELECT USING (
  organization_id = app_current_organization_id()
);

CREATE POLICY grants_visible ON grants FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND (
    (subject_type = 'user' AND subject_id = app_current_user_id())
    OR (space_id IS NOT NULL
        AND has_space_permission(app_current_user_id(), space_id, 'admin'))
  )
);

-- ---------------------------------------------------------------------------
-- Cognitive and journal tables — ENABLE + FORCE (spec §6.3, §8.3)
-- ---------------------------------------------------------------------------
-- FORCE means even the table owner is subject to these policies. Nothing here is read by the
-- permission function, so there is no recursion risk, and forcing removes the "connect as the
-- wrong role and see everything" failure mode entirely.

ALTER TABLE evidence          ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence          FORCE  ROW LEVEL SECURITY;
ALTER TABLE evidence_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_versions FORCE  ROW LEVEL SECURITY;
ALTER TABLE objects           ENABLE ROW LEVEL SECURITY;
ALTER TABLE objects           FORCE  ROW LEVEL SECURITY;
ALTER TABLE documents         ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents         FORCE  ROW LEVEL SECURITY;
ALTER TABLE document_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_segments FORCE  ROW LEVEL SECURITY;
ALTER TABLE commands          ENABLE ROW LEVEL SECURITY;
ALTER TABLE commands          FORCE  ROW LEVEL SECURITY;
ALTER TABLE events            ENABLE ROW LEVEL SECURITY;
ALTER TABLE events            FORCE  ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys  ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys  FORCE  ROW LEVEL SECURITY;
ALTER TABLE aggregate_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE aggregate_versions FORCE  ROW LEVEL SECURITY;
ALTER TABLE audit_entries     ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_entries     FORCE  ROW LEVEL SECURITY;
ALTER TABLE outbox_jobs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_jobs       FORCE  ROW LEVEL SECURITY;

-- Evidence: read requires scope + read permission; writes require write permission.
CREATE POLICY evidence_read ON evidence FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY evidence_insert ON evidence FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY evidence_update ON evidence FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  -- The WITH CHECK clause is what stops a row being *moved* into another space or
  -- organization by an UPDATE — spec §3.5, exactly one space, permanently.
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

-- evidence_versions has no tenancy columns of its own; it inherits scope by joining evidence,
-- which is itself RLS-filtered. A version is visible exactly when its evidence is.
CREATE POLICY evidence_versions_read ON evidence_versions FOR SELECT USING (
  EXISTS (SELECT 1 FROM evidence e WHERE e.id = evidence_versions.evidence_id)
);
CREATE POLICY evidence_versions_insert ON evidence_versions FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM evidence e
    WHERE e.id = evidence_versions.evidence_id
      AND app_can_access_space(e.space_id, 'write')
  )
);

CREATE POLICY objects_read ON objects FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY objects_insert ON objects FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY documents_read ON documents FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY documents_insert ON documents FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

-- Segments carry the search vector and the embedding. §8.4 calls out embeddings and snippets
-- explicitly: a leak here is a leak of content even though no content column is selected.
CREATE POLICY segments_read ON document_segments FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY segments_insert ON document_segments FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY segments_update ON document_segments FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );
CREATE POLICY segments_delete ON document_segments FOR DELETE USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY commands_read ON commands FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY commands_insert ON commands FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY events_read ON events FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY events_insert ON events FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY idempotency_read ON idempotency_keys FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY idempotency_insert ON idempotency_keys FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);

CREATE POLICY aggregate_versions_all ON aggregate_versions FOR ALL
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

-- Audit is append-only (spec §19.2): SELECT and INSERT policies exist; UPDATE and DELETE do
-- not. With RLS enabled and no applicable policy, PostgreSQL denies by default — so the
-- absence of a policy here is the enforcement, not an oversight.
CREATE POLICY audit_read ON audit_entries FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND (space_id IS NULL OR has_space_permission(app_current_user_id(), space_id, 'read'))
);
CREATE POLICY audit_insert ON audit_entries FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
);

-- Outbox: brain-api enqueues within its own tenant scope.
CREATE POLICY outbox_tenant_read ON outbox_jobs FOR SELECT
  TO robbie_app
  USING (organization_id = app_current_organization_id());
CREATE POLICY outbox_tenant_insert ON outbox_jobs FOR INSERT
  TO robbie_app
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

-- brain-worker leases across tenants because the queue is installation-wide and a job's owner
-- is not known until it has been claimed. This is the single deliberate cross-tenant grant in
-- the schema, and it is confined to one role and one table. Having leased a job, the worker
-- opens a new transaction with that job's organization and space context to do the actual
-- work, so every write it performs is checked by the same policies as everyone else's.
CREATE POLICY outbox_worker_lease ON outbox_jobs FOR SELECT TO robbie_worker USING (true);
CREATE POLICY outbox_worker_update ON outbox_jobs FOR UPDATE TO robbie_worker
  USING (true) WITH CHECK (true);
