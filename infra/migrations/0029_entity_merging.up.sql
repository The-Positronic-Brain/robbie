-- 0029 — Merging, renaming and other names for entities (ADR 0025).
--
-- One mechanism: `entities.merged_into`. NULL means the entity is a root; otherwise the row is
-- another name for the entity it points to. `claim_entities` is never rewritten, so a merge is
-- undone by clearing the pointer and every claim link is exactly where it was. Chains are
-- allowed (A -> B, then B -> C); readers resolve to the root with a recursive query, so undoing
-- B -> C brings A back along with B.
--
-- Security-sensitive, and handled here rather than left to the application:
--
--   * RLS cannot stop a merge across the tenancy boundary. Both rows are individually visible to
--     whoever writes the pointer (a person with write access to two spaces, or a bug), so a
--     trigger refuses a pointer unless source and target share organisation and space, as 0026
--     does for claim links. A target the writer cannot see raises the same error as one that does
--     not exist, so the message says nothing about another tenant's rows.
--   * The pointer must never form a cycle: a cycle makes "resolve to the root" loop forever and
--     leaves a group with no name. The rule is that a merge target must itself be a root at the
--     moment of merging. A new edge then leaves a node and enters a node with no outgoing edge,
--     which cannot close a loop. That check is only sound if nothing changes between reading the
--     target and committing, and under READ COMMITTED two transactions can each read the other's
--     row as a root (A into B while B into A) and both commit. So the trigger first takes ONE
--     transaction-scoped advisory lock per space. Writers that set a pointer in the same space
--     are serialised; the second one reads the first one's committed row (every statement gets a
--     fresh snapshot in READ COMMITTED) and is refused. Row locks on the target are deliberately
--     not used: two opposite merges would each hold their own row and wait for the other's, a
--     deadlock. With one lock, taken before any other lock the trigger needs and never followed
--     by another, there is no lock order to get wrong (a move between spaces takes two, sorted).
--     The application takes the same lock at the start of every entity command, so it is also
--     acquired before the command's row locks. The same lock covers deleting, moving and
--     restoring an entity, so those cannot race a merge into it either.
--     The lock is keyed by space, so a hash collision between two spaces only serialises them,
--     it cannot weaken anything.
--   * Only NULL -> X (merge) and X -> NULL (split) are allowed. Re-pointing X -> Y would skip the
--     "target is a root" check that is the whole argument above, so it is refused.
--   * An entity that other names point at cannot be soft-deleted, moved to another space, or
--     have its organisation changed: its names would be left dangling or cross-space.

-- 0008's UNIQUE (space_id, entity_type, canonical_name) predates the name key. Since 0026 the
-- partial unique index on (space_id, name_key) is what keeps one entity per name, and a canonical
-- name always came from its own key, so the older constraint never caught anything the key did
-- not. Renaming breaks that: a root renamed to "Robbie Prime" and the row that registers that
-- key for it carry the same canonical name and kind on purpose. The key index is the one that
-- matters, and it stays.
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_space_id_entity_type_canonical_name_key;

ALTER TABLE entities ADD COLUMN merged_into uuid REFERENCES entities(id) ON DELETE SET NULL;
ALTER TABLE entities ADD CONSTRAINT entities_not_merged_into_self
  CHECK (merged_into IS NULL OR merged_into <> id);
CREATE INDEX entities_merged_into ON entities (merged_into) WHERE merged_into IS NOT NULL;

CREATE FUNCTION entities_merge_integrity() RETURNS trigger
LANGUAGE plpgsql
-- Not SECURITY DEFINER: it reads as the writer, which is what makes an invisible target look
-- missing. The search path is pinned and pg_temp comes last, so a temporary table named
-- "entities" cannot stand in for the table being checked; every reference is qualified as well.
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  target_row record;
  lock_a     text;
  lock_b     text;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.merged_into IS NULL THEN
    RETURN NEW;
  END IF;

  -- Everything below reads other rows and decides on what it read, so the lock comes FIRST,
  -- before the children check as well as the target check: delete(B) racing merge(A -> B) would
  -- otherwise both pass and leave a live A pointing at a deleted B. A move between spaces locks
  -- the old and the new space, in sorted order, so two opposite moves cannot wait on each other.
  -- Reads after the lock see what the transaction we waited for committed (READ COMMITTED gives
  -- each statement a fresh snapshot).
  lock_a := NEW.space_id::text;
  lock_b := lock_a;
  IF TG_OP = 'UPDATE' THEN
    lock_b := OLD.space_id::text;
  END IF;
  IF lock_a > lock_b THEN
    lock_a := lock_b;
    lock_b := NEW.space_id::text;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('entities-merge:' || lock_a, 0));
  IF lock_b <> lock_a THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('entities-merge:' || lock_b, 0));
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Something that other names depend on is being moved or deleted.
    IF (NEW.space_id IS DISTINCT FROM OLD.space_id
        OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
        OR (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL))
       AND EXISTS (SELECT 1 FROM public.entities c
                    WHERE c.merged_into = NEW.id AND c.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'entities: % has other names pointing at it; split them first', NEW.id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.merged_into IS DISTINCT FROM OLD.merged_into
       AND OLD.merged_into IS NOT NULL AND NEW.merged_into IS NOT NULL THEN
      RAISE EXCEPTION 'entities: split % before merging it again', NEW.id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  IF NEW.merged_into IS NULL THEN
    RETURN NEW;
  END IF;

  -- Subject to RLS: a target the writer cannot read is "not visible", like a missing one.
  SELECT organization_id, space_id, deleted_at, merged_into INTO target_row
    FROM public.entities WHERE id = NEW.merged_into;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'entities: merge target % is not visible', NEW.merged_into
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF target_row.organization_id <> NEW.organization_id OR target_row.space_id <> NEW.space_id THEN
    RAISE EXCEPTION 'entities: an entity can only be merged within its own space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- A new pointer needs a live target that is itself a root. Restoring a deleted row that still
  -- points somewhere needs a live target too, but not a root: the target may have been merged
  -- into something since, which chains allow. A row that is already another name and stays
  -- one is otherwise not re-checked.
  IF TG_OP = 'INSERT' OR NEW.merged_into IS DISTINCT FROM OLD.merged_into
     OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
    IF target_row.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'entities: merge target % is deleted', NEW.merged_into
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.merged_into IS DISTINCT FROM OLD.merged_into THEN
    IF target_row.merged_into IS NOT NULL THEN
      RAISE EXCEPTION 'entities: merge target % is itself another name', NEW.merged_into
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- BEFORE, so a refused change never reaches the table. Not SECURITY DEFINER: the trigger reads
-- as the writer, which is what makes an invisible target look missing.
CREATE TRIGGER entities_merge_integrity
  BEFORE INSERT OR UPDATE OF merged_into, space_id, organization_id, deleted_at
  ON entities
  FOR EACH ROW EXECUTE FUNCTION entities_merge_integrity();
