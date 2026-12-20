-- 0030 — An agent proposes an answer to an open loop; a person confirms it (ADR 0023, addendum).
--
-- Answering an open loop closes it, and a closed loop drops out of the context pack's open
-- questions. An agent that obeys a poisoned document could otherwise close any question a person
-- is still waiting on. So an agent's answer is stored here, as a proposal, and the loop stays
-- `open` until a person answers it (with this text or other text) or discards the proposal.
--
-- Security-sensitive; what was checked and why nothing else changes:
--
--   * RLS. The policies on open_loops (0010) decide by organisation and space, never by column,
--     so the three new columns are covered by the same read and write rules as the row they sit
--     on. Who may WRITE a proposal versus an answer is decided by the command handler (an actor
--     rule, like claim acceptance), not by the database, exactly as for `answered_by`.
--   * Grants. robbie_app and robbie_worker get table-level SELECT/INSERT/UPDATE/DELETE through
--     the default privileges of 0001, and open_loops has no column-level grants, so new columns
--     are reachable by the same roles and no other.
--   * Integrity. The pending proposal is one unit: text, the service principal that wrote it and
--     when, all set or all null, so a proposal cannot exist without an author. A loop that is no
--     longer open cannot carry one, so answering (or dropping) a loop has to clear it in the same
--     statement, and a stale proposal cannot be read back as if it were pending.
--   * proposed_by_sp keeps the default NO ACTION on delete: removing a service principal that has
--     a pending proposal is refused rather than silently erasing the author.
--   * Existing rows. Loops an agent closed before this migration stay closed: an answer that has
--     stood for a while may have been relied on, so reopening it is a person's choice. They are the
--     rows with status = 'answered' AND answered_by IS NULL.

ALTER TABLE open_loops
  ADD COLUMN proposed_answer text,
  ADD COLUMN proposed_by_sp  uuid REFERENCES service_principals(id),
  ADD COLUMN proposed_at     timestamptz,
  ADD CONSTRAINT open_loops_proposal_is_whole
    CHECK ((proposed_answer IS NULL) = (proposed_by_sp IS NULL)
       AND (proposed_answer IS NULL) = (proposed_at IS NULL)),
  ADD CONSTRAINT open_loops_proposal_only_while_open
    CHECK (status = 'open' OR proposed_answer IS NULL);
