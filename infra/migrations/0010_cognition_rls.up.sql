-- 0010 — RLS for the cognitive and mission tables, and the mission timeline index.
--
-- Same shape as migration 0005: ENABLE plus FORCE on everything, reads require the space to be
-- in the requested scope AND permitted, writes require write permission, and the UPDATE
-- policies repeat the predicate in WITH CHECK so a row cannot be moved across the tenancy
-- boundary by an update.
--
-- Adding a table without adding its policies would make it invisible rather than public
-- (PostgreSQL denies by default once RLS is enabled), but a table left out of this file
-- entirely would have no RLS at all — so tests/rls asserts the full list.

ALTER TABLE observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE observations FORCE  ROW LEVEL SECURITY;
ALTER TABLE claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE claims FORCE  ROW LEVEL SECURITY;
ALTER TABLE claim_support ENABLE ROW LEVEL SECURITY;
ALTER TABLE claim_support FORCE  ROW LEVEL SECURITY;
ALTER TABLE claim_contradictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE claim_contradictions FORCE  ROW LEVEL SECURITY;
ALTER TABLE claim_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE claim_dependencies FORCE  ROW LEVEL SECURITY;
ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE entities FORCE  ROW LEVEL SECURITY;
ALTER TABLE relations ENABLE ROW LEVEL SECURITY;
ALTER TABLE relations FORCE  ROW LEVEL SECURITY;
ALTER TABLE intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE intents FORCE  ROW LEVEL SECURITY;
ALTER TABLE missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE missions FORCE  ROW LEVEL SECURITY;
ALTER TABLE mission_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_links FORCE  ROW LEVEL SECURITY;
ALTER TABLE decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE decisions FORCE  ROW LEVEL SECURITY;
ALTER TABLE plan_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_nodes FORCE  ROW LEVEL SECURITY;
ALTER TABLE open_loops ENABLE ROW LEVEL SECURITY;
ALTER TABLE open_loops FORCE  ROW LEVEL SECURITY;
ALTER TABLE artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifacts FORCE  ROW LEVEL SECURITY;
ALTER TABLE outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcomes FORCE  ROW LEVEL SECURITY;

ALTER TABLE entity_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_aliases FORCE  ROW LEVEL SECURITY;
ALTER TABLE decision_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_options FORCE  ROW LEVEL SECURITY;
ALTER TABLE mission_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_members FORCE  ROW LEVEL SECURITY;
ALTER TABLE plan_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_edges FORCE  ROW LEVEL SECURITY;

CREATE POLICY observations_read ON observations FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY observations_insert ON observations FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY observations_update ON observations FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY claims_read ON claims FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY claims_insert ON claims FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY claims_update ON claims FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY claim_support_read ON claim_support FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY claim_support_insert ON claim_support FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY claim_support_update ON claim_support FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY claim_contradictions_read ON claim_contradictions FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY claim_contradictions_insert ON claim_contradictions FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY claim_contradictions_update ON claim_contradictions FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY claim_dependencies_read ON claim_dependencies FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY claim_dependencies_insert ON claim_dependencies FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY claim_dependencies_update ON claim_dependencies FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY entities_read ON entities FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY entities_insert ON entities FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY entities_update ON entities FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY relations_read ON relations FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY relations_insert ON relations FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY relations_update ON relations FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY intents_read ON intents FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY intents_insert ON intents FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY intents_update ON intents FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY missions_read ON missions FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY missions_insert ON missions FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY missions_update ON missions FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY mission_links_read ON mission_links FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY mission_links_insert ON mission_links FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY mission_links_update ON mission_links FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY decisions_read ON decisions FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY decisions_insert ON decisions FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY decisions_update ON decisions FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY plan_nodes_read ON plan_nodes FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY plan_nodes_insert ON plan_nodes FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY plan_nodes_update ON plan_nodes FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY open_loops_read ON open_loops FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY open_loops_insert ON open_loops FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY open_loops_update ON open_loops FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY artifacts_read ON artifacts FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY artifacts_insert ON artifacts FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY artifacts_update ON artifacts FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

CREATE POLICY outcomes_read ON outcomes FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);
CREATE POLICY outcomes_insert ON outcomes FOR INSERT WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'write')
);
CREATE POLICY outcomes_update ON outcomes FOR UPDATE
  USING (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id()
    AND app_can_access_space(space_id, 'write')
  );

-- entity_aliases has no tenancy columns; it is visible exactly when its entities row is.
CREATE POLICY entity_aliases_read ON entity_aliases FOR SELECT USING (
  EXISTS (SELECT 1 FROM entities p WHERE p.id = entity_aliases.entity_id)
);
CREATE POLICY entity_aliases_insert ON entity_aliases FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM entities p
    WHERE p.id = entity_aliases.entity_id AND app_can_access_space(p.space_id, 'write')
  )
);
CREATE POLICY entity_aliases_update ON entity_aliases FOR UPDATE
  USING (EXISTS (SELECT 1 FROM entities p WHERE p.id = entity_aliases.entity_id))
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM entities p
      WHERE p.id = entity_aliases.entity_id AND app_can_access_space(p.space_id, 'write')
    )
  );

-- decision_options has no tenancy columns; it is visible exactly when its decisions row is.
CREATE POLICY decision_options_read ON decision_options FOR SELECT USING (
  EXISTS (SELECT 1 FROM decisions p WHERE p.id = decision_options.decision_id)
);
CREATE POLICY decision_options_insert ON decision_options FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM decisions p
    WHERE p.id = decision_options.decision_id AND app_can_access_space(p.space_id, 'write')
  )
);
CREATE POLICY decision_options_update ON decision_options FOR UPDATE
  USING (EXISTS (SELECT 1 FROM decisions p WHERE p.id = decision_options.decision_id))
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM decisions p
      WHERE p.id = decision_options.decision_id AND app_can_access_space(p.space_id, 'write')
    )
  );

-- mission_members has no tenancy columns; it is visible exactly when its missions row is.
CREATE POLICY mission_members_read ON mission_members FOR SELECT USING (
  EXISTS (SELECT 1 FROM missions p WHERE p.id = mission_members.mission_id)
);
CREATE POLICY mission_members_insert ON mission_members FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM missions p
    WHERE p.id = mission_members.mission_id AND app_can_access_space(p.space_id, 'write')
  )
);
CREATE POLICY mission_members_update ON mission_members FOR UPDATE
  USING (EXISTS (SELECT 1 FROM missions p WHERE p.id = mission_members.mission_id))
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM missions p
      WHERE p.id = mission_members.mission_id AND app_can_access_space(p.space_id, 'write')
    )
  );

-- plan_edges has no tenancy columns; it is visible exactly when its missions row is.
CREATE POLICY plan_edges_read ON plan_edges FOR SELECT USING (
  EXISTS (SELECT 1 FROM missions p WHERE p.id = plan_edges.mission_id)
);
CREATE POLICY plan_edges_insert ON plan_edges FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM missions p
    WHERE p.id = plan_edges.mission_id AND app_can_access_space(p.space_id, 'write')
  )
);
CREATE POLICY plan_edges_update ON plan_edges FOR UPDATE
  USING (EXISTS (SELECT 1 FROM missions p WHERE p.id = plan_edges.mission_id))
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM missions p
      WHERE p.id = plan_edges.mission_id AND app_can_access_space(p.space_id, 'write')
    )
  );

-- The mission timeline (F08).
--
-- Denormalising mission_id onto events makes the timeline one indexed scan of the journal
-- instead of a union across eight tables. The journal already holds every state change in
-- order, so it IS the timeline — this column just makes it addressable.
ALTER TABLE events ADD COLUMN mission_id uuid;

CREATE INDEX idx_events_mission ON events (mission_id, sequence)
  WHERE mission_id IS NOT NULL;
