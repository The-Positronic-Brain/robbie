-- Nothing to undo here: 0028 only routes entity jobs to the capability 0027 granted, and that
-- stays granted until 0027 itself is rolled back, whose down migration sends every entity job,
-- in any state, back to `extract_claims`.
SELECT 1;
