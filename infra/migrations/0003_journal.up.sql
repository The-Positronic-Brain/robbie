-- 0003 — journal, outbox and audit (spec §9.2, §10, §15.4).
--
-- Spec §10.1: this is NOT pure event sourcing. The journal is the authoritative history and
-- current-state tables are updated in the same transaction, so the application never has to
-- replay all of history to serve a request. Both halves commit together or neither does.

-- Spec §10.4 — idempotency. Checked before any work happens; the stored result is replayed
-- verbatim so a phone flushing its outbox twice cannot duplicate a voice note or an action.
CREATE TABLE idempotency_keys (
  client_command_id  uuid NOT NULL,
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id           uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  -- Guards against a client reusing an ID for different content (spec §19.1 "acción repetida").
  payload_hash       text NOT NULL,
  command_id         uuid NOT NULL,
  result             jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, client_command_id)
);

-- Spec §3.2 — every write enters as a command. This table records the request; `events`
-- records what it changed.
CREATE TABLE commands (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id           uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  client_command_id  uuid NOT NULL,
  command_type       text NOT NULL,
  actor_type         text NOT NULL CHECK (actor_type IN ('user', 'service_principal', 'system')),
  actor_id           uuid,
  device_id          uuid REFERENCES devices(id),
  payload            jsonb NOT NULL,
  payload_hash       text NOT NULL,
  status             text NOT NULL CHECK (status IN ('accepted', 'rejected')),
  rejection_reason   text,
  request_id         uuid,
  trace_id           text,
  issued_at          timestamptz NOT NULL,
  recorded_at        timestamptz NOT NULL DEFAULT now()
);

-- Spec §3.3 — every relevant mutation emits an event.
-- `sequence` is a single installation-wide BIGSERIAL: it is the total order that the change
-- stream cursor (§17.2) is built on. Per-tenant sequences would not give clients one cursor.
CREATE TABLE events (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  sequence           bigserial NOT NULL UNIQUE,
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id           uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  event_type         text NOT NULL,
  aggregate_type     text NOT NULL,
  aggregate_id       uuid NOT NULL,
  aggregate_version  integer NOT NULL,
  command_id         uuid REFERENCES commands(id),
  actor_id           uuid,
  payload            jsonb NOT NULL,
  occurred_at        timestamptz NOT NULL DEFAULT now()
);

-- Spec §10.3 — optimistic concurrency. One row per aggregate; the version increments per
-- command, and interactive updates must present the version they expect.
CREATE TABLE aggregate_versions (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  aggregate_type   text NOT NULL,
  aggregate_id     uuid NOT NULL,
  version          integer NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (aggregate_type, aggregate_id)
);

-- Spec §15.4 — the job queue. A PostgreSQL table is the authority; workers lease with
-- FOR UPDATE SKIP LOCKED. NATS/Temporal only if a measured throughput need appears (§3.14).
CREATE TABLE outbox_jobs (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  job_type         text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'leased', 'succeeded', 'failed', 'dead')),
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 5,
  -- Lease, not lock: a worker that dies mid-job has its lease expire and the job returns to
  -- the pool, rather than being stuck until an operator intervenes.
  leased_by        text,
  leased_at        timestamptz,
  lease_until      timestamptz,
  run_after        timestamptz NOT NULL DEFAULT now(),
  last_error       text,
  command_id       uuid REFERENCES commands(id),
  trace_id         text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Spec §19.2 — append-only. No UPDATE or DELETE grant is ever issued on this table, and the
-- RLS policies in 0005 deliberately omit UPDATE/DELETE entirely.
CREATE TABLE audit_entries (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid REFERENCES spaces(id) ON DELETE SET NULL,
  actor_type       text NOT NULL CHECK (actor_type IN ('user', 'service_principal', 'system')),
  actor_id         uuid,
  action           text NOT NULL,
  resource_type    text NOT NULL,
  resource_id      uuid,
  outcome          text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
  command_id       uuid,
  request_id       uuid,
  trace_id         text,
  -- Structured, non-sensitive detail only (spec §24: IDs are logged, content is not).
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_commands_org_recorded ON commands (organization_id, recorded_at DESC);
CREATE INDEX idx_commands_space ON commands (space_id);
CREATE INDEX idx_events_sequence ON events (sequence);
CREATE INDEX idx_events_org_space_seq ON events (organization_id, space_id, sequence);
CREATE INDEX idx_events_aggregate ON events (aggregate_type, aggregate_id, aggregate_version);
CREATE INDEX idx_audit_org_occurred ON audit_entries (organization_id, occurred_at DESC);

-- The queue's hot path: "next runnable job of a type I can handle".
CREATE INDEX idx_outbox_claimable ON outbox_jobs (job_type, run_after)
  WHERE status = 'pending';
CREATE INDEX idx_outbox_expired_leases ON outbox_jobs (lease_until)
  WHERE status = 'leased';
