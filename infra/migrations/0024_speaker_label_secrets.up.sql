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
-- job's own sensitivity. Raise every job that has not finished and carries one of the segments,
-- or the note itself, so a retry or a first lease cannot reach a lower-ceiling worker. A job
-- that is leased right now is taken back as well: its holder was chosen for the old rating, and
-- leaving the lease would let it fetch the input and complete. Back to `pending`, it is leased
-- again by a worker allowed to see it. What a worker already received cannot be recalled.
UPDATE ai_jobs j
   SET sensitivity = 'secret',
       status = CASE WHEN j.status = 'leased' THEN 'pending' ELSE j.status END,
       leased_by_worker = CASE WHEN j.status = 'leased' THEN NULL ELSE j.leased_by_worker END,
       leased_at = CASE WHEN j.status = 'leased' THEN NULL ELSE j.leased_at END,
       lease_until = CASE WHEN j.status = 'leased' THEN NULL ELSE j.lease_until END,
       run_after = CASE WHEN j.status = 'leased' THEN now() ELSE j.run_after END,
       updated_at = now()
 WHERE j.status IN ('pending', 'leased', 'failed')
   AND j.sensitivity <> 'secret'
   AND EXISTS (
     SELECT 1 FROM document_segments s
      WHERE s.secret_kinds IS NOT NULL
        AND (scan_secrets(s.speaker) IS NOT NULL OR scan_secrets(s.original_speaker) IS NOT NULL)
        AND (j.payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id', s.id::text))
             OR j.payload ->> 'evidence_id' = s.evidence_id::text)
   );
