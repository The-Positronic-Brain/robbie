-- Secret scanning (spec §11.4): "Antes de embeddings o proveedores externos: detectar claves,
-- tokens y passwords; bloquear o redactar según policy; clasificar sensibilidad."
--
-- Until now segment text went into AI-job payloads verbatim, so a pasted API key reached the
-- embedding worker — and, if that worker is a cloud endpoint, a third party. The scan lives in
-- the database, in a trigger on document_segments, because three separate writers produce
-- segment text (text indexing, transcription, transcript correction) and an application-level
-- scan is one forgotten call away from a hole. This is the same reasoning as RLS: enforce it
-- where the data lands, not where it is hoped to pass.
--
-- What it does, for any segment whose content matches:
--   1. `egress_text` holds the content with each secret replaced by `[REDACTED:<kind>]`. Every
--      AI-job producer sends `COALESCE(egress_text, content)`, so the redacted form is what
--      leaves. The original stays in `content` — evidence is never rewritten (§3.8).
--   2. `secret_kinds` records which kinds matched (never the values), for audit.
--   3. The segment and its evidence are classified `secret`, which §15.2 routing already keeps
--      away from cloud endpoints. Sensitivity is only ever raised, never lowered.
--
-- Patterns are deliberately high-precision. A false positive classifies a harmless note as
-- secret and hides it from lower ceilings; a false negative leaks. Both are bad, so the generic
-- `password = value` rule requires an assignment and an eight-character value.
ALTER TABLE document_segments
  ADD COLUMN egress_text   text,
  ADD COLUMN secret_kinds  text[];

CREATE FUNCTION secret_patterns()
RETURNS TABLE (kind text, pattern text, replacement text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('aws_access_key',  '\y(AKIA|ASIA)[0-9A-Z]{16}\y',                              '[REDACTED:aws_access_key]'),
    ('github_token',    '\ygh[pousr]_[A-Za-z0-9]{36,}',                             '[REDACTED:github_token]'),
    ('github_token',    '\ygithub_pat_[A-Za-z0-9_]{50,}',                           '[REDACTED:github_token]'),
    ('slack_token',     '\yxox[baprs]-[A-Za-z0-9-]{10,}',                           '[REDACTED:slack_token]'),
    ('api_key',         '\ysk-[A-Za-z0-9_-]{20,}',                                  '[REDACTED:api_key]'),
    ('google_api_key',  '\yAIza[0-9A-Za-z_-]{35}',                                  '[REDACTED:google_api_key]'),
    ('stripe_key',      '\y[sr]k_(live|test)_[0-9A-Za-z]{16,}',                     '[REDACTED:stripe_key]'),
    ('private_key',     '-----BEGIN [A-Z ]*PRIVATE KEY-----[^-]*(-----END [A-Z ]*PRIVATE KEY-----)?', '[REDACTED:private_key]'),
    ('jwt',             '\yeyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}', '[REDACTED:jwt]'),
    ('credential_url',  '(://[^\s:/@]+:)[^\s@/]{3,}(@)',                            '\1[REDACTED:credential_url]\2'),
    ('password',        '(?i)((password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*["'']?)[^\s"'']{8,}', '\1[REDACTED:password]')
$$;

-- Kinds found in `input`, or NULL when it is clean.
CREATE FUNCTION scan_secrets(input text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT array_agg(DISTINCT p.kind ORDER BY p.kind)
  FROM secret_patterns() p
  WHERE input ~ p.pattern
$$;

CREATE FUNCTION redact_secrets(input text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  p record;
  result text := input;
BEGIN
  FOR p IN SELECT pattern, replacement FROM secret_patterns() LOOP
    result := regexp_replace(result, p.pattern, p.replacement, 'g');
  END LOOP;
  RETURN result;
END;
$$;

CREATE FUNCTION document_segments_scan() RETURNS trigger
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
  -- Whatever was embedded before for this text no longer matches what may leave.
  IF TG_OP = 'UPDATE' AND NEW.content IS DISTINCT FROM OLD.content THEN
    NEW.embedded_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_segments_scan
  BEFORE INSERT OR UPDATE OF content ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_scan();

-- A segment classified secret classifies the evidence it belongs to. Raised, never lowered.
CREATE FUNCTION document_segments_classify_evidence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.secret_kinds IS NOT NULL THEN
    UPDATE evidence SET sensitivity = 'secret', updated_at = now()
    WHERE id = NEW.evidence_id AND sensitivity <> 'secret';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER document_segments_classify_evidence
  AFTER INSERT OR UPDATE OF content ON document_segments
  FOR EACH ROW EXECUTE FUNCTION document_segments_classify_evidence();
