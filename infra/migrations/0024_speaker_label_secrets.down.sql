-- Back to 0023: content-only scanning. Classifications already raised stay raised.
CREATE OR REPLACE FUNCTION document_segments_scan() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  kinds text[];
BEGIN
  kinds := scan_secrets(NEW.content);
  IF kinds IS NULL THEN
    NEW.egress_text := NULL;
    NEW.secret_kinds := NULL;
  ELSE
    NEW.egress_text := redact_secrets(NEW.content);
    NEW.secret_kinds := kinds;
    NEW.sensitivity := 'secret';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.content IS DISTINCT FROM OLD.content THEN
    NEW.embedded_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER document_segments_scan ON document_segments;
CREATE TRIGGER document_segments_scan
  BEFORE INSERT OR UPDATE OF content ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_scan();

DROP TRIGGER document_segments_classify_evidence ON document_segments;
CREATE TRIGGER document_segments_classify_evidence
  AFTER INSERT OR UPDATE OF content ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_classify_evidence();
