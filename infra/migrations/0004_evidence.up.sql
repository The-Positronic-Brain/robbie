-- 0004 — evidence, objects and segments (spec §9.3, §11).
--
-- Spec §3.8: "La evidencia original se conserva separada de inferencias e índices."
--   objects            — immutable bytes, content-addressed
--   evidence           — the tracked thing, with provenance
--   evidence_versions  — its history; corrections add versions, they do not overwrite
--   document_segments  — derived, reconstructible index material (§3.9)
--
-- Segments can always be rebuilt from evidence. Evidence can never be rebuilt from segments.
-- That asymmetry is why deletion (§19.5) targets objects and cascades to derivations.

-- Content-addressed store. The same bytes captured twice in a space are stored once
-- (spec §11.2 step 4) but may be referenced by several pieces of evidence.
CREATE TABLE objects (
  content_hash     text PRIMARY KEY CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  byte_size        bigint NOT NULL CHECK (byte_size >= 0),
  media_type       text NOT NULL,
  -- Where the bytes live: a path under the content-addressed root, or an S3 key (§21.3).
  storage_backend  text NOT NULL DEFAULT 'filesystem'
                     CHECK (storage_backend IN ('filesystem', 's3', 'inline')),
  storage_key      text NOT NULL,
  -- Spec §19.5 — sensitive objects are wrapped by a per-space key; verifiable deletion
  -- destroys the key material rather than trusting an overwrite.
  encryption_key_id uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);

CREATE TABLE evidence (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id             uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  kind                 text NOT NULL CHECK (kind IN ('text', 'file', 'audio', 'image')),
  title                text,
  media_type           text,
  ingest_state         text NOT NULL DEFAULT 'received'
                         CHECK (ingest_state IN ('received', 'stored', 'parsed', 'segmented',
                                                 'enriched', 'proposed', 'reviewed', 'indexed',
                                                 'available', 'failed')),
  ingest_error         text,
  current_version      integer NOT NULL DEFAULT 1,

  -- Common envelope (spec §9.7) — present on every cognitive object.
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  valid_from           timestamptz,
  valid_to             timestamptz,
  recorded_at          timestamptz NOT NULL DEFAULT now(),
  source_type          text NOT NULL DEFAULT 'user'
                         CHECK (source_type IN ('user', 'device', 'connector', 'model',
                                                'system', 'import')),
  source_id            uuid,
  confidence           real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  review_state         text NOT NULL DEFAULT 'accepted'
                         CHECK (review_state IN ('proposed', 'tentative', 'accepted',
                                                 'rejected', 'retracted', 'superseded')),
  sensitivity          text NOT NULL DEFAULT 'internal'
                         CHECK (sensitivity IN ('public', 'internal', 'confidential', 'secret')),
  retention_policy_id  uuid,
  schema_version       integer NOT NULL DEFAULT 1,
  content_hash         text,
  deleted_at           timestamptz,
  metadata             jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Corrections and re-ingests append a version; the original is never mutated in place
-- (spec §1 "provenance, vigencia, corrección, retractación y olvido").
CREATE TABLE evidence_versions (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  evidence_id    uuid NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
  version        integer NOT NULL,
  content_hash   text REFERENCES objects(content_hash),
  -- Small text captures live inline; anything larger is a row in `objects`.
  text_content   text,
  byte_size      bigint,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  change_reason  text,
  UNIQUE (evidence_id, version)
);

-- Parsed document structure (spec §11.2 step 6).
CREATE TABLE documents (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  evidence_id    uuid NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id       uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  parser         text NOT NULL,
  parser_version text NOT NULL,
  language       text,
  page_count     integer,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Spec §11.2 step 7 — segments carry position and parent context so a citation can point at
-- an exact span rather than a whole document (§12.1 step 12).
CREATE TABLE document_segments (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  evidence_id      uuid NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
  document_id      uuid REFERENCES documents(id) ON DELETE CASCADE,
  ordinal          integer NOT NULL,
  parent_id        uuid REFERENCES document_segments(id) ON DELETE CASCADE,
  heading_path     text[],
  content          text NOT NULL,
  start_offset     integer NOT NULL DEFAULT 0,
  end_offset       integer NOT NULL DEFAULT 0,
  token_count      integer,
  sensitivity      text NOT NULL DEFAULT 'internal'
                     CHECK (sensitivity IN ('public', 'internal', 'confidential', 'secret')),
  -- Spec §12.2 — GIN over a generated tsvector. Language is fixed to 'simple' for now:
  -- per-language configuration needs the language detection that arrives with parsers in
  -- Fase 3, and a wrong stemmer is worse than none.
  search_vector    tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  -- Spec §12.2 — dimension is fixed at 768 for the initial embedding model. NO HNSW index:
  -- exact search until measured volume justifies approximation, because approximate filtering
  -- happens after the scan and can silently drop tenant-filtered results (§6.3).
  embedding        vector(768),
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (evidence_id, ordinal)
);

CREATE INDEX idx_evidence_org_space ON evidence (organization_id, space_id);
CREATE INDEX idx_evidence_created ON evidence (created_at DESC);
CREATE INDEX idx_evidence_valid_to ON evidence (valid_to);
CREATE INDEX idx_evidence_state ON evidence (ingest_state) WHERE ingest_state <> 'available';
CREATE INDEX idx_evidence_hash ON evidence (space_id, content_hash);
CREATE INDEX idx_objects_space ON objects (organization_id, space_id);
CREATE INDEX idx_segments_evidence ON document_segments (evidence_id, ordinal);
CREATE INDEX idx_segments_space ON document_segments (organization_id, space_id);
CREATE INDEX idx_segments_search ON document_segments USING gin (search_vector);
