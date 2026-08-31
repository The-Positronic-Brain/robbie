-- 0018 — resumable upload sessions, and transcripts as timed segments.
--
-- Two changes, both in service of §18's voice pipeline: a way for bytes to arrive, and a place
-- for what a transcript knows that plain text does not.

-- ---------------------------------------------------------------------------
-- Upload sessions (spec §17.2 — POST /v1/uploads, PATCH /v1/uploads/{id})
-- ---------------------------------------------------------------------------
--
-- A session is a declaration followed by bytes. The client says how many bytes are coming and
-- what their SHA-256 will be; the server appends chunks at explicit offsets and refuses to
-- finish until both promises hold.
--
-- Offsets are explicit rather than implied by arrival order because that is the whole point of
-- resumability: a client that lost its connection asks how far it got and continues, and two
-- retries of the same chunk must converge rather than append twice (§10.4, §17.3).
CREATE TABLE upload_sessions (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  -- What the finished object will become. Only the kinds that need bytes appear here.
  kind             text NOT NULL CHECK (kind IN ('audio', 'image', 'file')),
  media_type       text NOT NULL,
  title            text,
  -- Declared up front. A session that receives more than this is rejected rather than grown:
  -- an unbounded append is a way to fill a disk.
  declared_bytes   bigint NOT NULL CHECK (declared_bytes > 0),
  received_bytes   bigint NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
  -- Optional. When present, completion verifies it and refuses on mismatch, which turns a
  -- truncated or reordered upload into an error here instead of a corrupt object later.
  declared_hash    text CHECK (declared_hash IS NULL OR declared_hash ~ '^[a-f0-9]{64}$'),
  storage_key      text NOT NULL,
  status           text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'completed', 'aborted', 'expired')),
  -- What to do with the object once it lands: the mission to attach it to, whether to ask for
  -- speaker diarization, a language hint. Read at completion, never by the worker.
  intent           jsonb NOT NULL DEFAULT '{}'::jsonb,
  sensitivity      text NOT NULL DEFAULT 'internal'
                     CHECK (sensitivity IN ('public', 'internal', 'confidential', 'secret')),
  evidence_id      uuid REFERENCES evidence(id) ON DELETE SET NULL,
  created_by       uuid NOT NULL REFERENCES users(id),
  device_id        uuid REFERENCES devices(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- An abandoned session holds disk. Sweeping is by this column, not by age of last write,
  -- so a client that goes quiet for an hour mid-upload still loses its partial file.
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  completed_at     timestamptz
);

CREATE INDEX upload_sessions_open ON upload_sessions (expires_at) WHERE status = 'open';
CREATE INDEX upload_sessions_space ON upload_sessions (space_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Transcripts (spec §18, ADR 0018)
-- ---------------------------------------------------------------------------
--
-- A transcript segment is a document segment: it has content, it is searchable, it can be
-- cited, and the context compiler can budget it. What it has that a paragraph of text does not
-- is a position in time and a voice.
--
-- Adding three nullable columns rather than a `transcript_segments` table keeps retrieval,
-- citation and context compilation working unchanged for audio. A second table would have
-- needed all three taught about it, and the two would have drifted.
ALTER TABLE document_segments
  ADD COLUMN start_ms integer CHECK (start_ms IS NULL OR start_ms >= 0),
  ADD COLUMN end_ms   integer CHECK (end_ms IS NULL OR end_ms >= 0),
  -- 'speaker_1', 'speaker_2', … Anonymous by construction: diarization establishes that two
  -- voices differ, never whose they are, and binding one to a person is a claim that goes
  -- through review (ADR 0018).
  ADD COLUMN speaker  text;

-- Playing a note from the moment a search result matched needs the segments in time order.
CREATE INDEX document_segments_timeline ON document_segments (evidence_id, start_ms)
  WHERE start_ms IS NOT NULL;

-- A voice note recorded while working on a mission belongs to it (§2.3 "reanudación de
-- misiones"). Nullable and ON DELETE SET NULL: evidence outlives the mission it was captured
-- during, because the recording is still true after the work is closed.
ALTER TABLE evidence
  ADD COLUMN mission_id uuid REFERENCES missions(id) ON DELETE SET NULL;

CREATE INDEX evidence_by_mission ON evidence (mission_id, created_at DESC)
  WHERE mission_id IS NOT NULL AND deleted_at IS NULL;

-- Listing voice notes without scanning every capture in the space.
CREATE INDEX evidence_by_kind ON evidence (space_id, kind, created_at DESC)
  WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

ALTER TABLE upload_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE upload_sessions FORCE  ROW LEVEL SECURITY;

-- Reading a session tells you an upload is in progress and how far it got. That is scoped like
-- any other row: the space, and read permission on it.
CREATE POLICY upload_sessions_read ON upload_sessions FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY upload_sessions_insert ON upload_sessions FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY upload_sessions_update ON upload_sessions FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  -- Same reason as evidence_update: without WITH CHECK, an UPDATE could move a session into
  -- another space (§3.5).
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

GRANT SELECT, INSERT, UPDATE ON upload_sessions TO robbie_app;

-- ---------------------------------------------------------------------------
-- Resolving the space of an id-addressed upload or recording
-- ---------------------------------------------------------------------------
--
-- Migration 0012's chicken-and-egg, in two more places. `PATCH /v1/uploads/{id}` and
-- `GET /v1/evidence/{id}/audio` know an id and not a space, and `withTenantTransaction` needs
-- the space up front — while reading it needs a transaction, which needs the space.
--
-- Same answer, same function, two more branches. It stays constrained to spaces the caller can
-- already reach, so an id belonging to another tenant produces no row and is indistinguishable
-- from an id that was never issued (§8.4).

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
