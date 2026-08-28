-- 0013 — model registry, AI jobs and embeddings (spec §9.6, §15, Epic G/H).
--
-- The rule this schema is built around (§2.5): "El worker no recibe credenciales de
-- PostgreSQL y no modifica el estado cognitivo directamente. Alquila jobs de alcance limitado,
-- devuelve resultados tipados y el Brain Server decide si los acepta."
--
-- So the queue lives here, the results land here, and the worker only ever sees the payload of
-- the job it leased. Nothing in this migration gives a worker a way to reach further.

-- ---------------------------------------------------------------------------
-- Model registry (§15.1)
-- ---------------------------------------------------------------------------
-- Every endpoint declares what it can do, where it runs, and how sensitive the data it may
-- see. `sensitivity_ceiling` is the load-bearing column: §15.2 routes a `secret` document to
-- the owner's own RTX machine and never to a cloud provider, and that decision is only
-- trustworthy if the ceiling is data rather than convention.
CREATE TABLE model_endpoints (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  -- NULL means the endpoint is available to every organization in this installation.
  organization_id      uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name                 text NOT NULL,
  provider             text NOT NULL,
  model                text NOT NULL,
  base_url             text,
  capabilities         jsonb NOT NULL DEFAULT '[]'::jsonb,
  modalities           jsonb NOT NULL DEFAULT '["text"]'::jsonb,
  context_window       integer,
  supports_structured_output boolean NOT NULL DEFAULT false,
  embedding_dimensions integer,
  sensitivity_ceiling  text NOT NULL DEFAULT 'internal'
                         CHECK (sensitivity_ceiling IN ('public','internal','confidential','secret')),
  -- Where the compute physically happens. §11.4 resolves allowed_compute_targets from this.
  location             text NOT NULL DEFAULT 'local'
                         CHECK (location IN ('local','private','cloud')),
  data_retention_policy text,
  cost_per_1k_tokens   numeric(12,6),
  typical_latency_ms   integer,
  health               text NOT NULL DEFAULT 'unknown'
                         CHECK (health IN ('unknown','healthy','degraded','unavailable')),
  last_health_check_at timestamptz,
  enabled              boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name)
);

-- §23 "prompt templates y model policies versionados como código" — a prompt is code, and a
-- claim produced by version 3 of a prompt must remain attributable to it (§11.3, G08).
CREATE TABLE prompt_templates (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  name         text NOT NULL,
  version      integer NOT NULL,
  task         text NOT NULL,
  template     text NOT NULL,
  content_hash text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

-- ---------------------------------------------------------------------------
-- Compute workers (§15.3)
-- ---------------------------------------------------------------------------
-- The ceiling a service principal is ALLOWED to claim. A worker declares a ceiling at
-- registration and the server clamps it to this value, so a compromised worker cannot make
-- itself eligible for the owner's most protected documents just by asking (§15.2).
--
-- Default 'internal': a newly registered agent never sees confidential or secret material
-- until someone deliberately raises it.
ALTER TABLE service_principals
  ADD COLUMN max_sensitivity text NOT NULL DEFAULT 'internal'
    CHECK (max_sensitivity IN ('public','internal','confidential','secret'));

-- A registered worker process. It authenticates as a service principal, so its tenancy comes
-- from that principal — a worker registered by one organization cannot lease another's job
-- without explicit trust (§15.3, last line).
CREATE TABLE compute_workers (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  service_principal_id  uuid NOT NULL REFERENCES service_principals(id) ON DELETE CASCADE,
  organization_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  capabilities          jsonb NOT NULL DEFAULT '[]'::jsonb,
  sensitivity_ceiling   text NOT NULL DEFAULT 'internal'
                          CHECK (sensitivity_ceiling IN ('public','internal','confidential','secret')),
  version               text,
  registered_at         timestamptz NOT NULL DEFAULT now(),
  last_heartbeat_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at            timestamptz
);

-- ---------------------------------------------------------------------------
-- AI jobs (§9.6, §15.4)
-- ---------------------------------------------------------------------------
-- Separate from `outbox_jobs` on purpose. outbox_jobs is internal work that brain-worker runs
-- with a database connection; ai_jobs is work leased over HTTP by a process outside the trust
-- boundary. Same leasing discipline, very different blast radius — merging them would make it
-- easy to hand an external worker an internal job by mistake.
CREATE TABLE ai_jobs (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id            uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  job_type            text NOT NULL,
  -- The minimum the worker needs. Never the whole document, never other rows.
  payload             jsonb NOT NULL,
  -- §11.4 / §15.2 — the routing constraint. A job carrying `secret` data may only be leased
  -- by a worker whose ceiling allows it, and the lease query enforces exactly that.
  sensitivity         text NOT NULL DEFAULT 'internal'
                        CHECK (sensitivity IN ('public','internal','confidential','secret')),
  required_capability text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','leased','succeeded','failed','dead','cancelled')),
  attempts            integer NOT NULL DEFAULT 0,
  max_attempts        integer NOT NULL DEFAULT 3,
  leased_by_worker    uuid REFERENCES compute_workers(id) ON DELETE SET NULL,
  leased_at           timestamptz,
  lease_until         timestamptz,
  run_after           timestamptz NOT NULL DEFAULT now(),
  last_error          text,
  priority            integer NOT NULL DEFAULT 0,
  command_id          uuid,
  trace_id            text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz
);

-- One row per try (§9.6). Keeping attempts rather than a counter is what makes G08 possible:
-- which model, which prompt version, how long, and what it returned — for every attempt,
-- including the ones that failed.
CREATE TABLE ai_job_attempts (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  ai_job_id          uuid NOT NULL REFERENCES ai_jobs(id) ON DELETE CASCADE,
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  attempt            integer NOT NULL,
  worker_id          uuid REFERENCES compute_workers(id) ON DELETE SET NULL,
  model_endpoint_id  uuid REFERENCES model_endpoints(id) ON DELETE SET NULL,
  model_id           text,
  prompt_template_id uuid REFERENCES prompt_templates(id) ON DELETE SET NULL,
  prompt_version     text,
  outcome            text NOT NULL CHECK (outcome IN ('succeeded','failed')),
  error_code         text,
  error_message      text,
  duration_ms        integer,
  -- Kept for audit and replay (§27 Fase 7). Validated against a schema before anything reads
  -- it as meaning (§19.3).
  result             jsonb,
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ai_job_id, attempt)
);

-- ---------------------------------------------------------------------------
-- Embeddings (§12.2, H02/H03)
-- ---------------------------------------------------------------------------
-- Its own table rather than a column on document_segments, for two reasons:
--
--   1. Provenance. Which model produced this vector must be recorded, because comparing two
--      embedding models is exactly what the Fase 3 benchmark does (§12.4).
--   2. Reconstructibility. §3.9 — indexes are rebuildable. Changing embedding model means
--      re-embedding, and a separate table makes that a DELETE plus a re-enqueue rather than a
--      schema migration.
--
-- pgvector fixes dimensionality per column, so 384 is the installation default
-- (all-MiniLM-L6-v2: small, fast, good enough to self-host on a personal machine). A model
-- with different dimensions needs its own column, which is a deliberate, visible decision.
CREATE TABLE segment_embeddings (
  segment_id       uuid NOT NULL REFERENCES document_segments(id) ON DELETE CASCADE,
  model_endpoint_id uuid REFERENCES model_endpoints(id) ON DELETE SET NULL,
  model_id         text NOT NULL,
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  embedding        vector(384) NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, model_id)
);

-- The unused column this table replaces. It was never written to.
ALTER TABLE document_segments DROP COLUMN IF EXISTS embedding;
-- Progress marker so re-embedding after a model change is resumable.
ALTER TABLE document_segments ADD COLUMN embedded_at timestamptz;

-- ---------------------------------------------------------------------------
-- Evaluation (§12.4, H07)
-- ---------------------------------------------------------------------------
-- §3.14: "Toda optimización debe justificarse con métricas reales." Hybrid retrieval, a
-- reranker and a dedicated graph store are each gated on beating a measured baseline, which
-- means the baseline and the cases have to be stored, versioned and re-runnable.
CREATE TABLE evaluation_cases (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  suite            text NOT NULL,
  query            text NOT NULL,
  -- Evidence ids that SHOULD come back, in preference order.
  expected_evidence_ids uuid[] NOT NULL DEFAULT '{}',
  -- Evidence that must NOT come back. A leakage case names another tenant's evidence here.
  forbidden_evidence_ids uuid[] NOT NULL DEFAULT '{}',
  case_type        text NOT NULL DEFAULT 'relevance'
                     CHECK (case_type IN ('relevance','paraphrase','leakage','temporal','negation')),
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE evaluation_runs (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  suite            text NOT NULL,
  strategy         text NOT NULL,
  model_id         text,
  case_count       integer NOT NULL,
  -- §12.4's metric list. recall@k and nDCG say whether it works; leakage_rate says whether it
  -- is safe, and a run that improves the first while worsening the second is a failure.
  recall_at_1      real,
  recall_at_5      real,
  recall_at_10     real,
  ndcg_at_10       real,
  citation_precision real,
  leakage_rate     real,
  p50_latency_ms   integer,
  p95_latency_ms   integer,
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_ai_jobs_claimable ON ai_jobs (required_capability, priority DESC, run_after)
  WHERE status = 'pending';
CREATE INDEX idx_ai_jobs_expired ON ai_jobs (lease_until) WHERE status = 'leased';
CREATE INDEX idx_ai_jobs_org ON ai_jobs (organization_id, created_at DESC);
CREATE INDEX idx_ai_job_attempts_job ON ai_job_attempts (ai_job_id, attempt);
CREATE INDEX idx_compute_workers_sp ON compute_workers (service_principal_id);
CREATE INDEX idx_compute_workers_alive ON compute_workers (last_heartbeat_at)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_segment_embeddings_space ON segment_embeddings (organization_id, space_id);
CREATE INDEX idx_segments_unembedded ON document_segments (space_id)
  WHERE embedded_at IS NULL AND deleted_at IS NULL;
CREATE INDEX idx_evaluation_cases_suite ON evaluation_cases (suite);
CREATE INDEX idx_evaluation_runs_suite ON evaluation_runs (suite, created_at DESC);

-- Deliberately NO HNSW index (§12.2, §6.3).
--
-- pgvector's own README warns that filtering on an approximate index happens AFTER the scan,
-- so a tenant-filtered query can silently return fewer results than exist — in a multi-tenant
-- system that is a correctness bug wearing a performance costume. §12.2 says exact search
-- first, and to add approximation only once volume is measured and compared against exact
-- results. The benchmark in evals/ is where that comparison will happen.
