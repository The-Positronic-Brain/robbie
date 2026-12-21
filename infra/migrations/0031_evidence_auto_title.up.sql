-- 0031 — A title the system chose for a note that has none (see docs/api.md).
--
-- A voice note or a typed note with no title showed as "Untitled note" in every client. The
-- system now derives one, but it must never overwrite what a person typed, and it must never be
-- mistaken for what a person typed. So it lives in its own column: `title` stays exactly as the
-- person left it (null when they set none), `auto_title` holds the derived one with its source,
-- and the API returns COALESCE(title, auto_title) plus a flag saying which it is.
--
-- Security-sensitive; what was checked and why nothing else changes:
--
--   * RLS. The policies on evidence (0010) decide by organisation and space, never by column, so
--     the two new columns are covered by the same read and write rules as the row they sit on.
--   * Grants. robbie_app and robbie_worker get table-level SELECT/INSERT/UPDATE through the
--     default privileges of 0001 and evidence has no column-level grants, so the new columns
--     are reachable by the same roles and no other. No policy or grant is added or changed.
--   * Integrity. The title and its source are one unit, both null or both set, so a derived title
--     cannot exist without saying where it came from. 'model' means an untrusted model proposed
--     it; the server validated it (single line, 1..80 characters) before it got here, and this
--     column is the only thing such a result can ever write. The length cap is the database's
--     own backstop to the application's.
--   * Existing rows. Every row starts with both columns null: nothing is derived by this
--     migration, so it neither reads nor copies any note text.
ALTER TABLE evidence
  ADD COLUMN auto_title        text,
  ADD COLUMN auto_title_source text,
  ADD CONSTRAINT evidence_auto_title_source_valid
    CHECK (auto_title_source IS NULL OR auto_title_source IN ('transcript', 'text', 'model')),
  ADD CONSTRAINT evidence_auto_title_is_whole
    CHECK ((auto_title IS NULL) = (auto_title_source IS NULL)),
  ADD CONSTRAINT evidence_auto_title_length
    CHECK (auto_title IS NULL OR char_length(auto_title) BETWEEN 1 AND 120);

-- The model title is a job of its own (`title_note`), routed by capability like every other
-- (0027). Granted only to principals that already hold `extract_claims`: the same authority
-- (the extraction model reading a space's redacted text), so nobody gains access they lacked.
UPDATE service_principals
   SET capabilities = capabilities || '["title_note"]'::jsonb
 WHERE capabilities ? 'extract_claims'
   AND NOT capabilities ? 'title_note';
