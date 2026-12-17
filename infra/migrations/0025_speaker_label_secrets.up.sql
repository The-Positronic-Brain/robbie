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
--
-- A job leased right now cannot be fixed from here. Its holder was chosen for the old rating,
-- and a completion the server has already accepted is applied over several transactions that
-- neither a cancellation nor a revoked lease can stop. A job stays `leased` until that whole
-- completion has finished, so the only sound fence is to refuse to run while one is: stop the
-- workers (or let the leases finish or expire) and run the migration again. Nothing above has
-- been committed when this raises.
--
-- "Held" means what it means to the queue: a lease whose `lease_until` has passed is free to be
-- leased again (lease_ai_jobs, migration 0016). Such a job is treated as queued and raised
-- below, so a lease left behind by a worker that stopped cannot block this migration forever.
-- A completion accepted before it expired cannot write after it: every write of a completion
-- holds the lease first and is refused once it has expired (hold_job_lease, migration 0024),
-- and a write already in progress holds a share lock on the job that the LOCK below waits for.
--
-- Writes to ai_jobs wait until this transaction ends, so no job can be leased between the check
-- and the update below. Reads go on; the wait lasts as long as this migration does.
LOCK TABLE ai_jobs IN EXCLUSIVE MODE;

DO $$
DECLARE
  held integer;
BEGIN
  SELECT count(*) INTO held
    FROM ai_jobs j
   WHERE j.status = 'leased'
     AND j.lease_until >= now()
     AND j.sensitivity <> 'secret'
     AND EXISTS (
       SELECT 1 FROM document_segments s
        WHERE s.secret_kinds IS NOT NULL
          AND (scan_secrets(s.speaker) IS NOT NULL OR scan_secrets(s.original_speaker) IS NOT NULL)
          AND (j.payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id', s.id::text))
               OR j.payload ->> 'evidence_id' = s.evidence_id::text)
     );
  IF held > 0 THEN
    RAISE EXCEPTION
      'migration 0025: % AI job(s) to be reclassified secret are leased right now; stop the workers or wait for the leases to finish, then run it again',
      held;
  END IF;
END;
$$;

UPDATE ai_jobs j
   SET sensitivity = 'secret', updated_at = now()
 WHERE (j.status IN ('pending', 'failed') OR (j.status = 'leased' AND j.lease_until < now()))
   AND j.sensitivity <> 'secret'
   AND EXISTS (
     SELECT 1 FROM document_segments s
      WHERE s.secret_kinds IS NOT NULL
        AND (scan_secrets(s.speaker) IS NOT NULL OR scan_secrets(s.original_speaker) IS NOT NULL)
        AND (j.payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id', s.id::text))
             OR j.payload ->> 'evidence_id' = s.evidence_id::text)
   );
