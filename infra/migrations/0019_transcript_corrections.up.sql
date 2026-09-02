-- 0019 — a person may correct what the machine heard.
--
-- A transcript is a model's reading of a recording, and models mishear names, jargon and
-- anything said over a passing bus. The recording is the evidence; the transcript is a
-- derived artefact (§3.9). So this does not touch the audio — it lets a person fix the words
-- and keeps what the machine originally produced beside them.
--
-- Kept in place rather than versioned into a new row, unlike a claim correction (§11.3).
-- The reason is citation: `claim_support.segment_id` points at a span of a recording, and the
-- span does not move when its transcription is fixed. Superseding the row would break every
-- citation to it, or force a rewrite of them, to record that a word was misheard. What must
-- survive is the ability to answer "what did the model actually say, and who changed it" —
-- and that is what these four columns are for.

ALTER TABLE document_segments
  -- NULL means never edited. Set on the first correction only, so it always holds the
  -- machine's own output no matter how many times a person revises after that.
  ADD COLUMN original_content text,
  ADD COLUMN original_speaker text,
  -- Who, and when. §0.5 — "person or agent" must stay answerable for every stored assertion,
  -- and a corrected transcript is an assertion about what was said.
  ADD COLUMN edited_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN edited_at timestamptz;

-- Two readers need "has a person touched this transcript": the note list, which says so, and
-- the transcript-completion path, which refuses to overwrite human corrections with a later
-- model run.
CREATE INDEX document_segments_edited ON document_segments (evidence_id)
  WHERE edited_at IS NOT NULL;

-- `search_vector` is GENERATED ALWAYS from `content` (migration 0004), so full-text search
-- follows a correction with no further work. Embeddings do not: they live in
-- `segment_embeddings` and are recomputed by an `embed` job the correction enqueues, with
-- `embedded_at` reset to NULL so `idx_segments_unembedded` (0013) sees the segment again.
