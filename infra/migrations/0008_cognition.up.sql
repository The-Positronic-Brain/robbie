-- 0008 — the cognitive model (spec §9.4, Epic E).
--
-- The distinction this schema exists to make: an OBSERVATION is what a source said, a CLAIM is
-- something the system holds to be true. Observations are cheap and never wrong — they only
-- record that something was stated. Claims carry truth value, and truth value can be
-- withdrawn, which is what §1 means by "provenance, vigencia, corrección, retractación".
--
-- Everything here obeys §3.4: a model may PROPOSE a claim, never accept one.

-- What a source said, tied to the exact span that said it (spec §11.3).
CREATE TABLE observations (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id             uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  evidence_id          uuid REFERENCES evidence(id) ON DELETE CASCADE,
  segment_id           uuid REFERENCES document_segments(id) ON DELETE SET NULL,
  content              text NOT NULL,
  -- Offsets into the segment, so an observation can be quoted exactly.
  start_offset         integer,
  end_offset           integer,

  -- Common envelope (§9.7).
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  valid_from           timestamptz,
  valid_to             timestamptz,
  recorded_at          timestamptz NOT NULL DEFAULT now(),
  source_type          text NOT NULL DEFAULT 'model'
                         CHECK (source_type IN ('user','device','connector','model','system','import')),
  source_id            uuid,
  confidence           real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  review_state         text NOT NULL DEFAULT 'proposed'
                         CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                                 'retracted','superseded')),
  sensitivity          text NOT NULL DEFAULT 'internal'
                         CHECK (sensitivity IN ('public','internal','confidential','secret')),
  retention_policy_id  uuid,
  schema_version       integer NOT NULL DEFAULT 1,
  content_hash         text,
  deleted_at           timestamptz,
  -- Provenance of the model run that produced this (§11.3).
  model_id             text,
  prompt_version       text,
  job_id               uuid,
  metadata             jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Something the system holds to be true, or was asked to consider.
CREATE TABLE claims (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id             uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  -- Nullable: a claim can outlive the mission that discovered it, and most facts are not
  -- about a mission at all.
  mission_id           uuid,
  statement            text NOT NULL,
  claim_type           text NOT NULL DEFAULT 'fact'
                         CHECK (claim_type IN ('fact','preference','constraint','assumption',
                                               'definition','procedure')),

  -- Truth maintenance. A retracted claim is never deleted: §19.5 separates withdrawing a
  -- belief from erasing the record that it was ever held.
  superseded_by        uuid REFERENCES claims(id) ON DELETE SET NULL,
  supersedes           uuid REFERENCES claims(id) ON DELETE SET NULL,
  retracted_at         timestamptz,
  retracted_by         uuid REFERENCES users(id),
  retraction_reason    text,
  -- Set when an ancestor was retracted or corrected and this claim has not been re-examined.
  -- See ADR 0012: dependents are FLAGGED, never auto-retracted.
  needs_review_reason  text,
  needs_review_since   timestamptz,

  -- Common envelope (§9.7).
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  valid_from           timestamptz,
  valid_to             timestamptz,
  recorded_at          timestamptz NOT NULL DEFAULT now(),
  source_type          text NOT NULL DEFAULT 'model'
                         CHECK (source_type IN ('user','device','connector','model','system','import')),
  source_id            uuid,
  confidence           real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  review_state         text NOT NULL DEFAULT 'proposed'
                         CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                                 'retracted','superseded')),
  sensitivity          text NOT NULL DEFAULT 'internal'
                         CHECK (sensitivity IN ('public','internal','confidential','secret')),
  retention_policy_id  uuid,
  schema_version       integer NOT NULL DEFAULT 1,
  content_hash         text,
  deleted_at           timestamptz,
  model_id             text,
  prompt_version       text,
  job_id               uuid,
  metadata             jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- §11.3: "No se acepta una claim sin evidencia o marcado explícito de 'user assertion'."
  -- The support requirement itself is enforced in the accept handler, which can count rows in
  -- claim_support; what the schema can enforce is that a retraction is always explained.
  CONSTRAINT claims_retraction_is_explained
    CHECK (retracted_at IS NULL OR retraction_reason IS NOT NULL)
);

-- Which evidence supports or refutes a claim (§9.4). This is what makes a claim auditable:
-- a claim with no support row and no 'user' source_type is an unsupported assertion.
CREATE TABLE claim_support (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  claim_id         uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  evidence_id      uuid REFERENCES evidence(id) ON DELETE CASCADE,
  segment_id       uuid REFERENCES document_segments(id) ON DELETE SET NULL,
  observation_id   uuid REFERENCES observations(id) ON DELETE SET NULL,
  support_type     text NOT NULL DEFAULT 'supports'
                     CHECK (support_type IN ('supports','refutes')),
  weight           real NOT NULL DEFAULT 1.0,
  excerpt          text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);

-- Two claims that cannot both be true. Recorded rather than resolved automatically: deciding
-- which one survives is a judgement, and §3.4 keeps judgement with the human.
CREATE TABLE claim_contradictions (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id           uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  claim_a_id         uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  claim_b_id         uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  detected_by        text NOT NULL DEFAULT 'user'
                       CHECK (detected_by IN ('user','model','system')),
  status             text NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open','resolved','dismissed')),
  resolution         text,
  resolved_claim_id  uuid REFERENCES claims(id) ON DELETE SET NULL,
  resolved_by        uuid REFERENCES users(id),
  resolved_at        timestamptz,
  note               text,
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- A contradiction is symmetric, so store it once: the handler orders the pair before insert.
  CONSTRAINT claim_contradictions_ordered CHECK (claim_a_id < claim_b_id),
  UNIQUE (claim_a_id, claim_b_id)
);

-- "This claim only holds because that one does." The edge the retraction cascade walks.
CREATE TABLE claim_dependencies (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id             uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  dependent_claim_id   uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  depends_on_claim_id  uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  dependency_type      text NOT NULL DEFAULT 'derived_from'
                         CHECK (dependency_type IN ('derived_from','assumes','specializes')),
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_dependencies_no_self CHECK (dependent_claim_id <> depends_on_claim_id),
  UNIQUE (dependent_claim_id, depends_on_claim_id)
);

-- Entities and relations (§9.4, E07). Kept in PostgreSQL deliberately: §12.3 forbids adding a
-- dedicated graph store until a benchmark shows recursive CTEs failing on real queries.
CREATE TABLE entities (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  entity_type      text NOT NULL,
  canonical_name   text NOT NULL,
  description      text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (space_id, entity_type, canonical_name)
);

CREATE TABLE entity_aliases (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  entity_id   uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, alias)
);

CREATE TABLE relations (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  source_id        uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_id        uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation_type    text NOT NULL,
  claim_id         uuid REFERENCES claims(id) ON DELETE SET NULL,
  valid_from       timestamptz,
  valid_to         timestamptz,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);

CREATE INDEX idx_observations_space ON observations (organization_id, space_id);
CREATE INDEX idx_observations_evidence ON observations (evidence_id);
CREATE INDEX idx_claims_space ON claims (organization_id, space_id);
CREATE INDEX idx_claims_mission ON claims (mission_id) WHERE mission_id IS NOT NULL;
CREATE INDEX idx_claims_state ON claims (review_state);
CREATE INDEX idx_claims_valid_to ON claims (valid_to);
CREATE INDEX idx_claims_needs_review ON claims (needs_review_since)
  WHERE needs_review_since IS NOT NULL;
CREATE INDEX idx_claim_support_claim ON claim_support (claim_id);
CREATE INDEX idx_claim_support_evidence ON claim_support (evidence_id);
CREATE INDEX idx_contradictions_a ON claim_contradictions (claim_a_id);
CREATE INDEX idx_contradictions_b ON claim_contradictions (claim_b_id);
CREATE INDEX idx_contradictions_open ON claim_contradictions (space_id) WHERE status = 'open';
-- Both directions: the cascade walks dependents, provenance walks ancestors.
CREATE INDEX idx_dependencies_dependent ON claim_dependencies (dependent_claim_id);
CREATE INDEX idx_dependencies_depends_on ON claim_dependencies (depends_on_claim_id);
CREATE INDEX idx_entities_space ON entities (organization_id, space_id);
CREATE INDEX idx_relations_source ON relations (source_id, relation_type);
CREATE INDEX idx_relations_target ON relations (target_id, relation_type);
