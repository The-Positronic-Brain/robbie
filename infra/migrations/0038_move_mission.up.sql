-- Migration 0038 — moving a mission to another space (ADR 0032).
--
-- Security-sensitive: SECURITY DEFINER functions that bypass RLS. Who is asking comes from the
-- session and never from an argument.

-- NULL when the caller cannot read the mission (or it is not there), otherwise whether they may
-- move it: its creator while they can still write there, or an owner of its space. Never an agent.
CREATE FUNCTION app_can_move_mission(p_mission_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_space uuid;
  v_creator uuid;
  v_level integer;
BEGIN
  SELECT m.space_id, m.created_by INTO v_space, v_creator
    FROM missions m
   WHERE m.id = p_mission_id AND m.organization_id = app_current_organization_id()
     AND m.deleted_at IS NULL;
  IF v_space IS NULL OR v_user IS NULL OR app_current_service_principal_id() IS NOT NULL THEN
    RETURN NULL;
  END IF;
  v_level := app_user_space_level(v_user, v_space);
  IF v_level < app_permission_level('read') THEN
    RETURN NULL;
  END IF;
  RETURN COALESCE(v_creator = v_user AND v_level >= app_permission_level('write'), false)
      OR EXISTS (SELECT 1 FROM space_memberships s
                  WHERE s.space_id = v_space AND s.user_id = v_user AND s.role = 'owner');
END;
$$;

-- Raises unless the caller may move this mission to that space.
CREATE FUNCTION app_check_mission_move(p_mission_id uuid, p_to_space uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_may boolean := app_can_move_mission(p_mission_id);
  v_level integer;
BEGIN
  IF v_may IS NULL THEN
    RAISE EXCEPTION 'Not found.' USING ERRCODE = 'RB404';
  END IF;
  v_level := app_user_space_level(app_current_user_id(), p_to_space);
  IF v_level < app_permission_level('read') THEN
    RAISE EXCEPTION 'Not found.' USING ERRCODE = 'RB404';
  ELSIF NOT v_may THEN
    RAISE EXCEPTION 'Only the person who created this mission, or an owner of its space, can move it.'
      USING ERRCODE = 'RB403';
  ELSIF v_level < app_permission_level('write') THEN
    RAISE EXCEPTION 'You can read that space but not write in it.' USING ERRCODE = 'RB403';
  ELSIF EXISTS (SELECT 1 FROM missions m WHERE m.id = p_mission_id AND m.space_id = p_to_space) THEN
    RAISE EXCEPTION 'The mission is already there.' USING ERRCODE = 'RB409';
  END IF;
END;
$$;

-- What a move would do: the one count, for the preview and for the move itself. Not SECURITY
-- DEFINER: called by the application it sees what the caller sees.
CREATE FUNCTION app_mission_move_counts(p_mission_id uuid)
RETURNS TABLE (notes integer, claims integer, entities integer, questions integer,
               decisions integer, artifacts integer)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    (SELECT count(*)::integer FROM evidence e
      WHERE e.deleted_at IS NULL
        AND (e.mission_id = p_mission_id
             OR EXISTS (SELECT 1 FROM mission_evidence l
                         WHERE l.mission_id = p_mission_id AND l.evidence_id = e.id
                           AND l.standing = 'confirmed'))),
    -- The claims a person is shown as the mission's. The rest are unlinked all the same.
    (SELECT count(*)::integer FROM claims c
      WHERE c.mission_id = p_mission_id AND c.deleted_at IS NULL AND c.retracted_at IS NULL
        AND c.superseded_by IS NULL AND (c.valid_from IS NULL OR c.valid_from <= now())
        AND (c.valid_to IS NULL OR c.valid_to > now())
        AND c.review_state IN ('accepted', 'proposed', 'tentative')),
    (SELECT count(*)::integer FROM mission_entities t WHERE t.mission_id = p_mission_id),
    (SELECT count(*)::integer FROM open_loops o
      WHERE o.mission_id = p_mission_id AND o.deleted_at IS NULL AND o.created_by IS NOT NULL),
    (SELECT count(*)::integer FROM decisions d
      WHERE d.mission_id = p_mission_id AND d.deleted_at IS NULL AND d.decided_by IS NOT NULL),
    (SELECT count(*)::integer FROM artifacts a
      WHERE a.mission_id = p_mission_id AND a.deleted_at IS NULL AND a.evidence_id IS NOT NULL)
$$;

CREATE FUNCTION app_move_mission(p_mission_id uuid, p_to_space uuid, p_expected_version integer)
RETURNS TABLE (version integer, notes integer, claims integer, from_space uuid,
               to_organization uuid, away_sequence bigint, arrived_sequence bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_user uuid := app_current_user_id();
  v_from uuid;
  v_from_org uuid := app_current_organization_id();
  v_to_org uuid;
  v_version integer;
  v_notes integer;
  v_claims integer;
  v_loops uuid[];
  v_decisions uuid[];
  v_outcomes uuid[];
  v_ids uuid[];
  v_pattern text;
  v_away bigint;
  v_arrived bigint;
BEGIN
  PERFORM app_check_mission_move(p_mission_id, p_to_space);
  SELECT m.space_id INTO v_from FROM missions m WHERE m.id = p_mission_id;

  -- Both spaces alone, always in id order, so two opposite moves wait instead of deadlocking.
  PERFORM pg_advisory_xact_lock(hashtextextended('erase:' || s.id::text, 0))
     FROM (SELECT id FROM unnest(ARRAY[v_from, p_to_space]) AS u(id) ORDER BY id) s;

  -- Asked again now that nobody else is writing in either.
  PERFORM 1 FROM missions m
    WHERE m.id = p_mission_id AND m.space_id = v_from AND m.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The mission has just been moved.' USING ERRCODE = 'RB409';
  END IF;
  PERFORM app_check_mission_move(p_mission_id, p_to_space);

  SELECT a.version INTO v_version FROM aggregate_versions a
   WHERE a.aggregate_type = 'mission' AND a.aggregate_id = p_mission_id FOR UPDATE;
  IF COALESCE(v_version, 0) <> p_expected_version THEN
    RAISE EXCEPTION 'The mission has changed since it was read. Read it again and retry.'
      USING ERRCODE = 'RB409';
  END IF;
  v_version := COALESCE(v_version, 0) + 1;
  SELECT s.organization_id INTO v_to_org FROM spaces s WHERE s.id = p_to_space;
  SELECT c.notes, c.claims INTO v_notes, v_claims FROM app_mission_move_counts(p_mission_id) c;

  -- What a person wrote goes. What an agent wrote may repeat what it read in the notes that
  -- stay: it is withdrawn, on neither side.
  v_loops := ARRAY(SELECT o.id FROM open_loops o
    WHERE o.mission_id = p_mission_id AND o.deleted_at IS NULL AND o.created_by IS NOT NULL);
  v_decisions := ARRAY(SELECT d.id FROM decisions d
    WHERE d.mission_id = p_mission_id AND d.deleted_at IS NULL AND d.decided_by IS NOT NULL);
  v_outcomes := ARRAY(SELECT o.id FROM outcomes o
    WHERE o.mission_id = p_mission_id AND o.deleted_at IS NULL AND o.created_by IS NOT NULL);
  v_ids := p_mission_id || v_loops || v_decisions || v_outcomes;
  v_pattern := array_to_string(
    v_ids
    || ARRAY(SELECT id FROM open_loops WHERE mission_id = p_mission_id)
    || ARRAY(SELECT id FROM decisions WHERE mission_id = p_mission_id)
    || ARRAY(SELECT id FROM outcomes WHERE mission_id = p_mission_id), '|');

  -- Context packs mix the mission with claims and notes: dropped, and compiled again on demand.
  DELETE FROM context_requests r
   WHERE r.organization_id = v_from_org AND (
     r.mission_id = p_mission_id OR r.task ~* v_pattern
     OR r.id IN (SELECT c.request_id FROM context_compilations c
                  WHERE c.organization_id = v_from_org AND (
                    c.mission_id = p_mission_id OR c.content::text ~* v_pattern
                    OR c.id IN (SELECT i.compilation_id FROM context_items i
                                 WHERE i.object_id = ANY(v_ids)))));

  UPDATE evidence SET mission_id = NULL, updated_at = now() WHERE mission_id = p_mission_id;
  UPDATE claims SET mission_id = NULL, updated_at = now() WHERE mission_id = p_mission_id;
  DELETE FROM mission_evidence WHERE mission_id = p_mission_id;
  DELETE FROM mission_entities WHERE mission_id = p_mission_id;
  DELETE FROM mission_links
   WHERE source_mission_id = p_mission_id OR target_mission_id = p_mission_id;
  UPDATE upload_sessions SET intent = intent - 'mission_id', updated_at = now()
   WHERE intent ->> 'mission_id' = p_mission_id::text;
  UPDATE intents SET promoted_to = NULL, updated_at = now() WHERE promoted_to = p_mission_id;
  DELETE FROM grants WHERE resource_type = 'mission' AND resource_id = p_mission_id;
  DELETE FROM mission_members
   WHERE mission_id = p_mission_id
     AND (user_id IS NULL
          OR app_user_space_level(user_id, p_to_space) < app_permission_level('read'));

  -- No decision or outcome points across the two sides.
  UPDATE decisions SET superseded_by = NULL
   WHERE superseded_by IS NOT NULL AND (id = ANY(v_decisions)) <> (superseded_by = ANY(v_decisions));
  UPDATE outcomes SET decision_id = NULL
   WHERE decision_id IS NOT NULL AND (id = ANY(v_outcomes)) <> (decision_id = ANY(v_decisions));

  UPDATE open_loops SET mission_id = NULL, deleted_at = COALESCE(deleted_at, now())
   WHERE mission_id = p_mission_id AND id <> ALL(v_loops);
  UPDATE decisions SET mission_id = NULL, deleted_at = COALESCE(deleted_at, now())
   WHERE mission_id = p_mission_id AND id <> ALL(v_decisions);
  UPDATE outcomes SET mission_id = NULL, deleted_at = COALESCE(deleted_at, now())
   WHERE mission_id = p_mission_id AND id <> ALL(v_outcomes);
  -- One made from a note carries its name and address: it stays with the note.
  UPDATE artifacts SET mission_id = NULL, updated_at = now()
   WHERE mission_id = p_mission_id AND evidence_id IS NOT NULL;
  UPDATE artifacts SET mission_id = NULL, deleted_at = COALESCE(deleted_at, now())
   WHERE mission_id = p_mission_id AND produced_by IS NULL;
  DELETE FROM plan_nodes WHERE mission_id = p_mission_id AND created_by IS NULL;

  -- An agent's answer, waiting or given before answers needed a person (ADR 0023).
  UPDATE open_loops
     SET proposed_answer = NULL, proposed_by_sp = NULL, proposed_at = NULL
   WHERE id = ANY(v_loops);
  UPDATE open_loops SET status = 'open', answer = NULL, answered_at = NULL
   WHERE id = ANY(v_loops) AND status = 'answered' AND answered_by IS NULL;

  -- The reason an agent gave for the state it is in.
  UPDATE missions m SET state_reason = NULL
   WHERE m.id = p_mission_id
     AND (SELECT c.actor_type FROM commands c
           WHERE c.command_type = 'mission.transition'
             AND c.payload ->> 'missionId' = p_mission_id::text
           ORDER BY c.recorded_at DESC LIMIT 1) = 'service_principal';

  UPDATE missions SET organization_id = v_to_org, space_id = p_to_space, intent_id = NULL,
                      updated_at = now()
   WHERE id = p_mission_id;
  UPDATE open_loops SET organization_id = v_to_org, space_id = p_to_space, updated_at = now()
   WHERE id = ANY(v_loops);
  UPDATE decisions SET organization_id = v_to_org, space_id = p_to_space, updated_at = now()
   WHERE id = ANY(v_decisions);
  UPDATE outcomes SET organization_id = v_to_org, space_id = p_to_space
   WHERE id = ANY(v_outcomes);
  UPDATE artifacts SET organization_id = v_to_org, space_id = p_to_space
   WHERE mission_id = p_mission_id;
  UPDATE plan_nodes SET organization_id = v_to_org, space_id = p_to_space
   WHERE mission_id = p_mission_id;
  UPDATE aggregate_versions SET organization_id = v_to_org, space_id = p_to_space
   WHERE aggregate_id = ANY(v_ids) AND aggregate_type <> 'mission_move';
  -- The command's own counter is written after this, by the caller, on the side it came from.
  UPDATE aggregate_versions SET organization_id = v_from_org, space_id = v_from
   WHERE aggregate_type = 'mission_move' AND aggregate_id = p_mission_id;
  INSERT INTO aggregate_versions (organization_id, space_id, aggregate_type, aggregate_id, version)
  VALUES (v_to_org, p_to_space, 'mission', p_mission_id, v_version)
  ON CONFLICT (aggregate_type, aggregate_id)
  DO UPDATE SET version = EXCLUDED.version, updated_at = now();

  -- A banner's words were composed where the mission was, for who could read that: none
  -- follows it.
  DELETE FROM notifications n
   WHERE n.subject_id::text ~* v_pattern OR n.dedupe_key ~* v_pattern;

  -- The change feed, one entry on each side, ids only. The journal locks, again in id order.
  PERFORM pg_advisory_xact_lock(hashtextextended('journal:' || s.id::text, 0))
     FROM (SELECT id FROM unnest(ARRAY[v_from, p_to_space]) AS u(id) ORDER BY id) s;
  INSERT INTO events (organization_id, space_id, event_type, aggregate_type, aggregate_id,
                      aggregate_version, actor_id, payload, mission_id)
  VALUES (v_from_org, v_from, 'mission.moved_away', 'mission', p_mission_id, v_version, v_user,
          jsonb_build_object('mission_id', p_mission_id), p_mission_id)
  RETURNING sequence INTO v_away;
  INSERT INTO events (organization_id, space_id, event_type, aggregate_type, aggregate_id,
                      aggregate_version, actor_id, payload, mission_id)
  VALUES (v_to_org, p_to_space, 'mission.arrived', 'mission', p_mission_id, v_version, v_user,
          jsonb_build_object('mission_id', p_mission_id), p_mission_id)
  RETURNING sequence INTO v_arrived;

  RETURN QUERY SELECT v_version, v_notes, v_claims, v_from, v_to_org, v_away, v_arrived;
END;
$$;

REVOKE EXECUTE ON FUNCTION app_can_move_mission(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_check_mission_move(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_mission_move_counts(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_move_mission(uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_move_mission(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_check_mission_move(uuid, uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_mission_move_counts(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_move_mission(uuid, uuid, integer) TO robbie_app;
