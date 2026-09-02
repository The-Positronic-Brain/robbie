DROP INDEX IF EXISTS document_segments_edited;
ALTER TABLE document_segments
  DROP COLUMN IF EXISTS edited_at,
  DROP COLUMN IF EXISTS edited_by,
  DROP COLUMN IF EXISTS original_speaker,
  DROP COLUMN IF EXISTS original_content;
