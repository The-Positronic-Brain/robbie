-- 0033 — notes belong to missions, and a mission is about something (ADR 0027).
--
-- Security-sensitive: two new tenant tables, and what is in `mission_evidence` decides which
-- claims an agent is handed. What the database holds, whoever writes:
--
--   * Both ends of a link, and the link, are in one space of one organization. RLS cannot say so:
--     each row is visible to somebody who can write in both spaces, and a private note linked to
--     a shared mission would be revealed to everyone in it. The foreign keys carry the space and
--     the organization with the id. Unlike a trigger they have no race to lose, and they also
--     refuse to move a linked note or mission to another space afterwards.
--   * Only a person writes one (ADR 0023). The write policies want a user session with no service
--     principal in it, and `decided_by` to be that user, so no link can be put in someone else's
--     name. The background worker has no write policy here.
--   * A decision is not erased. `mission_evidence` has no DELETE policy: unlinking and refusing a
--     suggestion are both `dismissed`, which is what stops the pair from being suggested again.
--
-- `evidence.mission_id` stays as the record of what a capture was made for. It is copied here once
-- and nothing reads it to decide what a mission contains any more.

-- What the foreign keys point at. `id` is already unique; these add nothing but the tenancy.
ALTER TABLE missions ADD CONSTRAINT missions_id_scope UNIQUE (id, organization_id, space_id);
ALTER TABLE evidence ADD CONSTRAINT evidence_id_scope UNIQUE (id, organization_id, space_id);
ALTER TABLE entities ADD CONSTRAINT entities_id_scope UNIQUE (id, organization_id, space_id);

CREATE TABLE mission_evidence (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id       uuid NOT NULL,
  evidence_id      uuid NOT NULL,
  standing         text NOT NULL CHECK (standing IN ('confirmed', 'dismissed')),
  decided_by       uuid NOT NULL REFERENCES users(id),
  -- When the person decided, which for a phone without a signal is before it was written here.
  decided_at       timestamptz NOT NULL DEFAULT now(),
  -- Counts the decisions about this pair, so a client can say which one it saw. No row is 0.
  version          integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mission_id, evidence_id),
  CONSTRAINT mission_evidence_mission FOREIGN KEY (mission_id, organization_id, space_id)
    REFERENCES missions (id, organization_id, space_id) ON DELETE CASCADE,
  CONSTRAINT mission_evidence_note FOREIGN KEY (evidence_id, organization_id, space_id)
    REFERENCES evidence (id, organization_id, space_id) ON DELETE CASCADE
);
CREATE INDEX mission_evidence_by_note ON mission_evidence (evidence_id);
CREATE INDEX mission_evidence_by_space ON mission_evidence (organization_id, space_id);

CREATE TABLE mission_entities (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id       uuid NOT NULL,
  entity_id        uuid NOT NULL,
  decided_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mission_id, entity_id),
  CONSTRAINT mission_entities_mission FOREIGN KEY (mission_id, organization_id, space_id)
    REFERENCES missions (id, organization_id, space_id) ON DELETE CASCADE,
  CONSTRAINT mission_entities_entity FOREIGN KEY (entity_id, organization_id, space_id)
    REFERENCES entities (id, organization_id, space_id) ON DELETE CASCADE
);
CREATE INDEX mission_entities_by_entity ON mission_entities (entity_id);
CREATE INDEX mission_entities_by_space ON mission_entities (organization_id, space_id);

ALTER TABLE mission_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_evidence FORCE  ROW LEVEL SECURITY;
ALTER TABLE mission_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_entities FORCE  ROW LEVEL SECURITY;

-- Reading is for whoever reads the space, agents included: a context pack is compiled as one.
CREATE POLICY mission_evidence_read ON mission_evidence FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY mission_evidence_insert ON mission_evidence FOR INSERT TO robbie_app WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_current_service_principal_id() IS NULL
  AND decided_by = app_current_user_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY mission_evidence_update ON mission_evidence FOR UPDATE TO robbie_app
  USING (
    organization_id = app_current_organization_id()
    AND app_current_service_principal_id() IS NULL
    AND app_current_user_id() IS NOT NULL
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_current_service_principal_id() IS NULL
    AND decided_by = app_current_user_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY mission_entities_read ON mission_entities FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY mission_entities_insert ON mission_entities FOR INSERT TO robbie_app WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_current_service_principal_id() IS NULL
  AND decided_by = app_current_user_id()
  AND app_can_access_space(space_id, 'write')
);
-- The set is replaced as a whole and the journal keeps what it was, so these rows may go.
CREATE POLICY mission_entities_delete ON mission_entities FOR DELETE TO robbie_app USING (
  organization_id = app_current_organization_id()
  AND app_current_service_principal_id() IS NULL
  AND app_current_user_id() IS NOT NULL
  AND app_can_access_space(space_id, 'write')
);

-- 0001 grants every table's four verbs by default. Row security already denies what has no policy;
-- this makes it an error rather than a silent nothing.
REVOKE DELETE ON mission_evidence FROM robbie_app, robbie_worker;
REVOKE INSERT, UPDATE ON mission_evidence FROM robbie_worker;
REVOKE UPDATE ON mission_entities FROM robbie_app, robbie_worker;
REVOKE INSERT, DELETE ON mission_entities FROM robbie_worker;

-- A capture a person made for a mission was that person saying so. Only those: text an agent
-- captured carries the person's id too (it uses their credential) and says `model`, and for an
-- import nobody knows who chose the mission. Those, and rows that recorded nobody, can come back
-- as suggestions. The space is compared because the column never was: a capture that named a
-- mission in another space keeps its column and gets no link.
INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                              decided_by, decided_at, created_at)
SELECT e.organization_id, e.space_id, e.mission_id, e.id, 'confirmed', e.created_by, e.created_at,
       e.created_at
  FROM evidence e
  JOIN missions m ON m.id = e.mission_id AND m.organization_id = e.organization_id
                 AND m.space_id = e.space_id
 WHERE e.deleted_at IS NULL AND m.deleted_at IS NULL
   AND e.created_by IS NOT NULL AND e.source_type IN ('user', 'device');

-- Suggestions read the newest notes of a space, a page at a time.
CREATE INDEX evidence_newest_in_space ON evidence (space_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX claims_newest_in_space ON claims (space_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
