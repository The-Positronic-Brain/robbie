-- Back to 0029. A pending proposal is unconfirmed agent text that was never an answer, so it is
-- dropped with its columns; every loop keeps its status and any answer a person gave.
ALTER TABLE open_loops
  DROP CONSTRAINT IF EXISTS open_loops_proposal_only_while_open,
  DROP CONSTRAINT IF EXISTS open_loops_proposal_is_whole,
  DROP COLUMN IF EXISTS proposed_at,
  DROP COLUMN IF EXISTS proposed_by_sp,
  DROP COLUMN IF EXISTS proposed_answer;
