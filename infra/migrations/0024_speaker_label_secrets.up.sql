-- Speaker labels are scanned for secrets too (spec §11.4, ADR 0021).
--
-- Migration 0023 scanned `content` only. A speaker label is also text a person can type (a
-- transcript correction names a voice), and it travels with every line it labels: into
-- extraction jobs, search results and context packs. A secret typed there left the note
-- classified as if it were clean.
--
-- The application now refuses such labels and redacts the label in extraction payloads, but the
-- classification belongs where 0023 put it, in the trigger, for the same reason: every writer,
-- and every row written before the application checks existed. So:
--   1. the scan covers `content`, `speaker` and `original_speaker`; any match records its kind
--      in `secret_kinds` and classifies the segment, and through the existing trigger its
--      evidence, `secret`. Raised, never lowered;
--   2. `egress_text` still derives from `content` alone. Labels are not rewritten: evidence is
--      never rewritten (§3.8), and producers that send a label redact it on the way out;
--   3. the triggers also fire when a label changes, and existing rows are rescanned below.
CREATE OR REPLACE FUNCTION document_segments_scan() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  content_kinds text[];
  kinds text[];
BEGIN
  content_kinds := scan_secrets(NEW.content);
  SELECT array_agg(DISTINCT k ORDER BY k) INTO kinds
  FROM unnest(
    coalesce(content_kinds, '{}')
    || coalesce(scan_secrets(NEW.speaker), '{}')
    || coalesce(scan_secrets(NEW.original_speaker), '{}')
  ) AS k;

  NEW.egress_text := CASE WHEN content_kinds IS NULL THEN NULL ELSE redact_secrets(NEW.content) END;
  IF kinds IS NULL THEN
    NEW.secret_kinds := NULL;
  ELSE
    NEW.secret_kinds := kinds;
    NEW.sensitivity := 'secret';
  END IF;
  -- Whatever was embedded before for this text no longer matches what may leave.
  IF TG_OP = 'UPDATE' AND NEW.content IS DISTINCT FROM OLD.content THEN
    NEW.embedded_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER document_segments_scan ON document_segments;
CREATE TRIGGER document_segments_scan
  BEFORE INSERT OR UPDATE OF content, speaker, original_speaker ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_scan();

DROP TRIGGER document_segments_classify_evidence ON document_segments;
CREATE TRIGGER document_segments_classify_evidence
  AFTER INSERT OR UPDATE OF content, speaker, original_speaker ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_classify_evidence();

-- Rows labelled before this migration: touching the label runs both triggers.
UPDATE document_segments
   SET speaker = speaker
 WHERE scan_secrets(speaker) IS NOT NULL
    OR scan_secrets(original_speaker) IS NOT NULL;

-- Jobs already queued for those rows were classified before the rescan, and §15.2 routes by the
-- job's own sensitivity, so every job that has not finished and carries one of the segments, or
-- the note itself, is raised.
CREATE TEMP TABLE reclassified_jobs ON COMMIT DROP AS
SELECT j.id, j.status
  FROM ai_jobs j
 WHERE j.status IN ('pending', 'leased', 'failed')
   AND j.sensitivity <> 'secret'
   AND EXISTS (
     SELECT 1 FROM document_segments s
      WHERE s.secret_kinds IS NOT NULL
        AND (scan_secrets(s.speaker) IS NOT NULL OR scan_secrets(s.original_speaker) IS NOT NULL)
        AND (j.payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id', s.id::text))
             OR j.payload ->> 'evidence_id' = s.evidence_id::text)
   );

-- Not yet held by anyone: raising the rating is enough, the next lease routes by it.
UPDATE ai_jobs j
   SET sensitivity = 'secret', updated_at = now()
  FROM reclassified_jobs r
 WHERE j.id = r.id AND r.status <> 'leased';

-- Held right now by a worker chosen for the old rating. Taking the lease back is not enough: a
-- completion already in flight would still land on the same job id once it is leased again.
-- So the held job is cancelled, which fences it (a lease is only resolved while `leased`), and
-- a fresh copy with its own id is queued at the new rating. What the old holder already
-- received cannot be recalled; whatever it sends back for the cancelled id is refused.
INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                     required_capability, priority, max_attempts, command_id, trace_id)
SELECT j.organization_id, j.space_id, j.job_type, j.payload, 'secret',
       j.required_capability, j.priority, j.max_attempts, j.command_id, j.trace_id
  FROM ai_jobs j JOIN reclassified_jobs r ON r.id = j.id
 WHERE r.status = 'leased';

UPDATE ai_jobs j
   SET status = 'cancelled', sensitivity = 'secret',
       last_error = 'reclassified secret by migration 0024 while leased; requeued as a new job',
       updated_at = now()
  FROM reclassified_jobs r
 WHERE j.id = r.id AND r.status = 'leased';
