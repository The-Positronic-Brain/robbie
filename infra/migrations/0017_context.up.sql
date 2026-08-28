-- 0017 — the Context Compiler's tables (spec §9.6, §13, Epic I).
--
-- §13.3 requires the compiler to "registrar exactamente qué recibió el consumidor" — record
-- exactly what the consumer received. That is not logging for its own sake. When an agent
-- makes a bad decision, the first question is what it was actually told, and an answer
-- reconstructed after the fact from current state is worthless: the state has moved on.
--
-- So a compilation is a durable artifact. The request, the resolved output, and the exact set
-- of source objects with the versions they had at that moment.

-- What was asked for (§13.1).
CREATE TABLE context_requests (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The compilation's "home" space, for RLS. Additional spaces appear in requested_space_ids.
  space_id            uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id          uuid REFERENCES missions(id) ON DELETE CASCADE,
  -- §3.6 — the scopes the caller explicitly asked for. Recorded so an audit can answer
  -- "which spaces could this context possibly have drawn from".
  requested_space_ids uuid[] NOT NULL,
  consumer_type       text NOT NULL,
  consumer_model      text,
  consumer_capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  task                text,
  known_revision      integer,
  max_tokens          integer NOT NULL DEFAULT 12000,
  max_latency_ms      integer,
  allowed_sensitivity text[] NOT NULL DEFAULT ARRAY['public','internal'],
  requested_sections  text[] NOT NULL DEFAULT '{}',
  requested_by        uuid REFERENCES users(id),
  requested_by_sp     uuid REFERENCES service_principals(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT context_requests_one_requester
    CHECK (requested_by IS NULL OR requested_by_sp IS NULL)
);

-- What was produced (§13.2, §13.3).
CREATE TABLE context_compilations (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  request_id         uuid NOT NULL REFERENCES context_requests(id) ON DELETE CASCADE,
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id           uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id         uuid REFERENCES missions(id) ON DELETE CASCADE,
  -- The mission's aggregate version at compile time. This is what a consumer passes back as
  -- `known_revision` to receive a delta (§13.3).
  revision           integer NOT NULL,
  /**
   * §13.5's cache key: hash(mission_revision, consumer_profile, task_fingerprint, scopes,
   * policy_revision, token_budget). Every input that could change the output is in it, so a
   * hit is safe to serve; a correction, a permission change or a retraction moves the
   * revision and the key changes with it.
   */
  cache_key          text NOT NULL,
  /**
   * A stable digest of the source objects and their content hashes (§13.3, "genera un
   * manifest estable"). Two compilations that drew on identical state produce the same
   * manifest even if their prose differs — which is what lets a consumer tell "nothing I
   * rely on changed" from "the wording changed".
   */
  manifest_hash      text NOT NULL,
  format             text NOT NULL DEFAULT 'json'
                       CHECK (format IN ('json','markdown','mcp','view_model','mobile')),
  -- The ContextIR itself, canonical JSON.
  content            jsonb NOT NULL,
  token_estimate     integer NOT NULL,
  -- Sections dropped to fit the budget (§13.3, "asigna presupuesto por sección"). Recorded
  -- because "the agent never saw the contradictions" is the explanation for a whole class of
  -- bad agent decisions.
  truncated_sections text[] NOT NULL DEFAULT '{}',
  compile_ms         integer,
  is_delta           boolean NOT NULL DEFAULT false,
  base_revision      integer,
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- Cache entries expire; the record of what a consumer received does not.
  expires_at         timestamptz
);

/**
 * Every object that went into a compilation (§13.3, "conserva citas").
 *
 * This is the provenance of a context pack. Given a claim an agent acted on, this table
 * answers which compilation delivered it, in which section, at what version — and given a
 * retracted claim, which packs are now stale.
 */
CREATE TABLE context_items (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  compilation_id  uuid NOT NULL REFERENCES context_compilations(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id        uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  section         text NOT NULL,
  object_type     text NOT NULL,
  object_id       uuid NOT NULL,
  -- The object's content hash when it was included. A later mismatch means the pack is stale.
  content_hash    text,
  ordinal         integer NOT NULL DEFAULT 0,
  token_estimate  integer,
  included        boolean NOT NULL DEFAULT true,
  -- Set when an object was retrieved but dropped, with the reason (budget, sensitivity,
  -- retracted). §13.3 records what the consumer received; this records what it did not.
  excluded_reason text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_context_requests_mission ON context_requests (mission_id, created_at DESC);
-- No partial index on expiry: `now()` is not IMMUTABLE, so it cannot appear in an index
-- predicate. Expiry is filtered at query time instead.
CREATE INDEX idx_context_compilations_cache ON context_compilations (cache_key, created_at DESC);
CREATE INDEX idx_context_compilations_mission
  ON context_compilations (mission_id, revision DESC);
CREATE INDEX idx_context_items_compilation ON context_items (compilation_id, section, ordinal);
-- "Which packs included this object" — the query a retraction runs to find stale context.
CREATE INDEX idx_context_items_object ON context_items (object_type, object_id);

ALTER TABLE context_requests     ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_requests     FORCE  ROW LEVEL SECURITY;
ALTER TABLE context_compilations ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_compilations FORCE  ROW LEVEL SECURITY;
ALTER TABLE context_items        ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_items        FORCE  ROW LEVEL SECURITY;

CREATE POLICY context_requests_read ON context_requests FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY context_requests_insert ON context_requests FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);

CREATE POLICY context_compilations_read ON context_compilations FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY context_compilations_insert ON context_compilations FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);

CREATE POLICY context_items_read ON context_items FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY context_items_insert ON context_items FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
