-- 0034 — A corrected source reaches the claims made from it (ADR 0028).
--
-- Correcting a transcript changed the words, the index and the title, and left every claim read
-- from the old words as it was. This gives the server somewhere to record three things: which
-- version of a note's words a reading was made from, which citations point at words since
-- corrected, and which proposal is a new wording of something a person already accepted.
--
-- Security-sensitive; what was checked and why the policies and grants do not change:
--
--   * RLS. Every new column sits on a table that already has ENABLE + FORCE row level security
--     and policies that decide by organisation and space, never by column (0005, 0010). They are
--     read and written under the same rules as the row. No table, policy, grant or function that
--     bypasses RLS is added.
--   * Tenancy. A proposed correction points from one claim to another, and RLS cannot stop a
--     link across spaces when both ids are visible to the writer, so a trigger refuses it, as
--     0022, 0026 and 0029 do for their links. An invisible target reads as missing.
--   * What the database does NOT decide: who may set these columns. As with acceptance (ADR 0023),
--     that is a rule of the command handlers; agents never hold database credentials.
--   * source_hash is a digest of words the same reader can already see in original_content.

-- How many times the WORDS of this note changed. A comma does not count (sourceWords in
-- @robbie-brain/domain). An extraction job carries the version it was made from and its result is
-- refused when this one is newer.
ALTER TABLE evidence
  ADD COLUMN text_version integer NOT NULL DEFAULT 1 CHECK (text_version >= 1),
  -- When a person last asked for this note to be read again, so that asking for a whole space
  -- goes through every note instead of returning to the same ones.
  ADD COLUMN reading_requested_at timestamptz;

ALTER TABLE claim_support
  -- The cited line (the whole note, for a citation without a line) was corrected after the claim
  -- was made from it, and the claim has not been settled against the new words. On an accepted
  -- claim it is set only when the passage it quotes is gone or the change may alter its meaning.
  ADD COLUMN source_corrected_at timestamptz,
  -- Digest of the words the claim was last settled against, kept from their first change, also one
  -- that raised no mark, so that undoing the corrections can be recognised.
  ADD COLUMN source_hash text,
  -- The change may alter what the claim says (another speaker, a negation, a number, a date, a word
  -- of the claim). Then only the original words settle it, not the return of the passage.
  ADD COLUMN source_meaning_changed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT claim_support_correction_is_whole
    CHECK (source_corrected_at IS NULL OR source_hash IS NOT NULL);

ALTER TABLE claims
  -- The accepted claim this proposal is a new wording of. A link for a person to decide on: it
  -- withdraws nothing by itself.
  ADD COLUMN proposed_correction_of uuid REFERENCES claims(id) ON DELETE SET NULL,
  -- Where a doubt raised by a corrected source started: the claim itself when its own passage
  -- disappeared, or the claim it rests on. Null for every other doubt. Only a doubt that has one
  -- can be cleared by the system, when the passage returns.
  ADD COLUMN needs_review_origin uuid REFERENCES claims(id) ON DELETE SET NULL,
  -- A source of this proposal was corrected at some point. Accepting it takes the version the
  -- person saw, whatever a later reading or correction says: an accept without one may have been
  -- decided before. Only a person's accept that names the version clears it.
  ADD COLUMN accept_needs_version boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT claims_correction_not_self CHECK (proposed_correction_of <> id);

CREATE INDEX idx_claim_support_segment ON claim_support (segment_id)
  WHERE segment_id IS NOT NULL;
CREATE INDEX idx_claim_support_corrected ON claim_support (claim_id)
  WHERE source_corrected_at IS NOT NULL;
CREATE INDEX idx_claims_needs_review_origin ON claims (needs_review_origin)
  WHERE needs_review_origin IS NOT NULL;
CREATE INDEX idx_claims_superseded_by ON claims (superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX idx_claims_supersedes ON claims (supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX idx_ai_jobs_note_extraction ON ai_jobs ((payload ->> 'evidence_id'))
  WHERE job_type = 'extract_claims';

CREATE FUNCTION claims_correction_integrity() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.proposed_correction_of IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.claims c
     WHERE c.id = NEW.proposed_correction_of
       AND c.organization_id = NEW.organization_id
       AND c.space_id = NEW.space_id
  ) THEN
    RAISE EXCEPTION 'claims: a proposed correction and the claim it corrects must share one space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER claims_correction_integrity
  BEFORE INSERT OR UPDATE OF proposed_correction_of, organization_id, space_id ON claims
  FOR EACH ROW EXECUTE FUNCTION claims_correction_integrity();
