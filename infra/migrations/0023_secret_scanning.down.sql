DROP TRIGGER IF EXISTS document_segments_classify_evidence ON document_segments;
DROP TRIGGER IF EXISTS document_segments_scan ON document_segments;
DROP FUNCTION IF EXISTS document_segments_classify_evidence();
DROP FUNCTION IF EXISTS document_segments_scan();
DROP FUNCTION IF EXISTS redact_secrets(text);
DROP FUNCTION IF EXISTS scan_secrets(text);
DROP FUNCTION IF EXISTS secret_patterns();
ALTER TABLE document_segments DROP COLUMN IF EXISTS secret_kinds, DROP COLUMN IF EXISTS egress_text;
