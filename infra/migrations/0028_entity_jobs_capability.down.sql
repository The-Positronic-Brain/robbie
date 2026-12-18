-- Nothing to undo here: 0028 only routes entity jobs to the capability 0027 granted, and that
-- stays granted until 0027 itself is rolled back, whose down migration cancels every entity job
-- not yet finished rather than handing it to a worker that cannot run it.
SELECT 1;
