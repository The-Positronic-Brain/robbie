-- Migration 0037 — deleting a note for good (ADR 0031).
--
-- One function erases a note and everything that carries its words. It is the only way any role
-- reaches the append-only tables: commands, events, idempotency_keys, audit_entries and the
-- context packs have no policy that lets a row be changed, and they keep none.
--
-- Security-sensitive: SECURITY DEFINER functions that bypass RLS. Who is asking comes from the
-- session and never from an argument.

-- What is left of a stored JSON document once the words are gone. Fail-closed: a string stays
-- only if it is an id, an instant, or sits under a key that holds a fixed vocabulary.
CREATE FUNCTION app_without_words(p_value jsonb, p_key text DEFAULT '') RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      IF p_key = 'metadata' THEN RETURN '{}'::jsonb; END IF;
      RETURN COALESCE((SELECT jsonb_object_agg(e.key, app_without_words(e.value, e.key))
                         FROM jsonb_each(p_value) e), '{}'::jsonb);
    WHEN 'array' THEN
      RETURN COALESCE((SELECT jsonb_agg(app_without_words(e.value, p_key) ORDER BY e.n)
                         FROM jsonb_array_elements(p_value) WITH ORDINALITY e(value, n)),
                      '[]'::jsonb);
    WHEN 'string' THEN
      IF p_value #>> '{}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         OR p_value #>> '{}' ~ '^\d{4}-\d{2}-\d{2}[T ][0-9:.+Z-]+$'
         OR p_key IN ('status', 'ingestState', 'ingest_state', 'aggregateType', 'eventType',
                      'claim_type', 'claimType', 'source_type', 'reviewState', 'review_state',
                      'loop_type', 'kind', 'supportType')
      THEN RETURN p_value;
      END IF;
      RETURN '""'::jsonb;
    ELSE
      RETURN p_value;
  END CASE;
END;
$$;

-- Which notes a row of support rests on: directly, through a line of one, or through an
-- observation of one. The one answer to that question, here and for the walk of a withdrawal.
CREATE FUNCTION app_support_notes()
RETURNS TABLE (support_id uuid, claim_id uuid, support_type text, live boolean, note_id uuid)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.id, s.claim_id, s.support_type, s.deleted_at IS NULL, s.evidence_id
    FROM claim_support s WHERE s.evidence_id IS NOT NULL
  UNION
  SELECT s.id, s.claim_id, s.support_type, s.deleted_at IS NULL, g.evidence_id
    FROM claim_support s JOIN document_segments g ON g.id = s.segment_id
  UNION
  SELECT s.id, s.claim_id, s.support_type, s.deleted_at IS NULL, o.evidence_id
    FROM claim_support s JOIN observations o ON o.id = s.observation_id
   WHERE o.evidence_id IS NOT NULL
  UNION
  SELECT s.id, s.claim_id, s.support_type, s.deleted_at IS NULL, g.evidence_id
    FROM claim_support s
    JOIN observations o ON o.id = s.observation_id
    JOIN document_segments g ON g.id = o.segment_id
$$;

-- The claims a note is a source of, and whether each goes with it. A claim goes when the note
-- was what it rested on: no other live source, and not a person's own word (`source_type`
-- 'user': written, corrected or accepted on their word). A model's or agent's rewording with no
-- source of its own goes with the claim it reworded.
--
-- Not SECURITY DEFINER: called by the application it sees what the caller sees; called by the
-- erasure below it sees everything.
CREATE FUNCTION app_note_claims(p_evidence_id uuid)
RETURNS TABLE (claim_id uuid, erased boolean)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH RECURSIVE
  cited AS (
    SELECT s.claim_id, bool_or(s.support_type = 'supports') AS supported
      FROM app_support_notes() s
     WHERE s.note_id = p_evidence_id
     GROUP BY s.claim_id
  ),
  elsewhere AS (
    SELECT DISTINCT s.claim_id
      FROM app_support_notes() s
      JOIN evidence e ON e.id = s.note_id AND e.deleted_at IS NULL
     WHERE s.support_type = 'supports' AND s.live AND e.id <> p_evidence_id
  ),
  gone(id) AS (
    SELECT c.id FROM claims c JOIN cited d ON d.claim_id = c.id
     WHERE d.supported AND c.source_type <> 'user'
       AND c.id NOT IN (SELECT w.claim_id FROM elsewhere w)
    UNION
    SELECT c.id FROM gone g
      JOIN claims c ON c.supersedes = g.id OR c.proposed_correction_of = g.id
     WHERE c.source_type <> 'user'
       AND c.id NOT IN (SELECT w.claim_id FROM elsewhere w)
  )
  SELECT g.id, true FROM gone g
  UNION ALL
  SELECT d.claim_id, false FROM cited d WHERE d.claim_id NOT IN (SELECT g.id FROM gone g)
$$;

-- NULL when the caller cannot read the note (or it is not there), otherwise whether they may
-- delete it: its author while they can still write there, or an owner of the space.
CREATE FUNCTION app_can_delete_note(p_evidence_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_space uuid;
  v_author uuid;
  v_level integer;
BEGIN
  SELECT e.space_id, e.created_by INTO v_space, v_author
    FROM evidence e
   WHERE e.id = p_evidence_id AND e.organization_id = app_current_organization_id()
     AND e.deleted_at IS NULL;
  IF v_space IS NULL OR v_user IS NULL OR app_current_service_principal_id() IS NOT NULL THEN
    RETURN NULL;
  END IF;
  v_level := app_user_space_level(v_user, v_space);
  IF v_level < app_permission_level('read') THEN
    RETURN NULL;
  END IF;
  RETURN COALESCE(v_author = v_user AND v_level >= app_permission_level('write'), false)
      OR EXISTS (SELECT 1 FROM space_memberships m
                  WHERE m.space_id = v_space AND m.user_id = v_user AND m.role = 'owner');
END;
$$;

-- Refuses whoever may not delete the note, then holds it.
--
-- Every tenant transaction holds its spaces' erasure lock shared from its first statement
-- (withTenantTransaction), and an erasure holds it alone: whoever read the note has committed
-- what they wrote before it is looked for, and whoever comes after finds it gone. Then the work
-- leased for it, which a completion holds outside any space (0024).
CREATE FUNCTION app_lock_note(p_evidence_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_may boolean := app_can_delete_note(p_evidence_id);
  v_pattern text;
BEGIN
  IF v_may IS NULL THEN
    RAISE EXCEPTION 'Not found.' USING ERRCODE = 'RB404';
  ELSIF NOT v_may THEN
    RAISE EXCEPTION 'Only the person who captured this note, or an owner of the space, can delete it.'
      USING ERRCODE = 'RB403';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('erase:' || e.space_id::text, 0))
     FROM evidence e WHERE e.id = p_evidence_id;

  SELECT string_agg(x.id::text, '|') INTO v_pattern FROM (
    SELECT p_evidence_id AS id
    UNION ALL SELECT g.id FROM document_segments g WHERE g.evidence_id = p_evidence_id
  ) x;
  PERFORM 1 FROM ai_jobs j
   WHERE j.organization_id = app_current_organization_id()
     AND j.status IN ('pending', 'leased') AND j.payload::text ~* v_pattern
   ORDER BY j.id FOR UPDATE;

  PERFORM 1 FROM evidence e WHERE e.id = p_evidence_id AND e.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not found.' USING ERRCODE = 'RB404';
  END IF;
END;
$$;

-- The erasure. The claims that depended on the erased ones are flagged by the application, by
-- the rules of a withdrawal, before this is called in the same transaction.
CREATE FUNCTION app_erase_note(p_evidence_id uuid)
RETURNS TABLE (erased_claims uuid[], flagged_claims uuid[], missions uuid[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_org uuid := app_current_organization_id();
  v_space uuid;
  v_hash text;
  v_segments uuid[];
  v_observations uuid[];
  v_cited uuid[];
  v_erased uuid[];
  v_flagged uuid[];
  v_missions uuid[];
  v_entities uuid[];
  v_ids uuid[];
  v_pattern text;
  v_commands uuid[];
  v_jobs uuid[];
  v_uploads uuid[];
BEGIN
  PERFORM app_lock_note(p_evidence_id);
  SELECT e.space_id, e.content_hash INTO v_space, v_hash FROM evidence e WHERE e.id = p_evidence_id;

  v_segments := ARRAY(SELECT g.id FROM document_segments g WHERE g.evidence_id = p_evidence_id);
  v_observations := ARRAY(
    SELECT o.id FROM observations o
     WHERE o.evidence_id = p_evidence_id OR o.segment_id = ANY(v_segments));
  SELECT COALESCE(array_agg(n.claim_id) FILTER (WHERE n.erased), '{}'),
         COALESCE(array_agg(n.claim_id) FILTER (WHERE NOT n.erased), '{}')
    INTO v_erased, v_cited
    FROM app_note_claims(p_evidence_id) n;
  PERFORM 1 FROM claims c WHERE c.id = ANY(v_erased || v_cited) ORDER BY c.id FOR UPDATE;

  v_flagged := ARRAY(
    SELECT c.id FROM claims c
     WHERE c.id = ANY(v_cited) AND c.deleted_at IS NULL AND c.retracted_at IS NULL
       AND c.review_state NOT IN ('retracted', 'rejected', 'superseded'));

  v_missions := ARRAY(
    SELECT l.mission_id FROM mission_evidence l
     WHERE l.evidence_id = p_evidence_id AND l.standing = 'confirmed'
    UNION SELECT c.mission_id FROM claims c
     WHERE c.id = ANY(v_erased || v_flagged) AND c.mission_id IS NOT NULL);

  -- Entities nothing else names, with everything merged into them.
  v_entities := ARRAY(
    WITH named AS (
      SELECT DISTINCT COALESCE(n.merged_into, n.id) AS root
        FROM claim_entities l JOIN entities n ON n.id = l.entity_id
       WHERE l.claim_id = ANY(v_erased)
    ), family AS (
      SELECT named.root, n.id FROM named JOIN entities n
        ON n.id = named.root OR n.merged_into = named.root
    )
    SELECT f.id FROM family f
     WHERE NOT EXISTS (
       SELECT 1 FROM family o
        WHERE o.root = f.root AND (
          EXISTS (SELECT 1 FROM claim_entities l
                   WHERE l.entity_id = o.id AND l.claim_id <> ALL(v_erased))
          OR EXISTS (SELECT 1 FROM mission_entities m WHERE m.entity_id = o.id)
          OR EXISTS (SELECT 1 FROM relations r
                      WHERE (r.source_id = o.id OR r.target_id = o.id)
                        AND (r.claim_id IS NULL OR r.claim_id <> ALL(v_erased))))));

  v_ids := p_evidence_id || v_segments || v_erased || v_entities
    || ARRAY(SELECT a.id FROM entity_aliases a WHERE a.entity_id = ANY(v_entities))
    || ARRAY(SELECT x.id FROM claim_contradictions x
              WHERE x.claim_a_id = ANY(v_erased) OR x.claim_b_id = ANY(v_erased))
    || v_observations;
  v_pattern := array_to_string(v_ids, '|');

  v_commands := ARRAY(
    SELECT c.id FROM commands c WHERE c.organization_id = v_org AND c.payload::text ~* v_pattern
    UNION SELECT e.command_id FROM events e
     WHERE e.organization_id = v_org AND e.aggregate_id = ANY(v_ids) AND e.command_id IS NOT NULL);
  v_uploads := ARRAY(
    SELECT u.id FROM upload_sessions u
     WHERE u.organization_id = v_org AND (
       u.evidence_id = p_evidence_id
       OR u.id::text IN (SELECT c.payload ->> 'uploadId' FROM commands c
                          WHERE c.id = ANY(v_commands))));

  -- The journal, the audit and the replay cache keep ids and times.
  UPDATE idempotency_keys k SET result = app_without_words(k.result)
   WHERE k.organization_id = v_org
     AND (k.command_id = ANY(v_commands) OR k.result::text ~* v_pattern);
  UPDATE events e SET payload = app_without_words(e.payload)
   WHERE e.organization_id = v_org
     AND (e.aggregate_id = ANY(v_ids) OR e.command_id = ANY(v_commands)
          OR e.payload::text ~* v_pattern);
  UPDATE audit_entries a SET detail = app_without_words(a.detail)
   WHERE a.organization_id = v_org
     AND (a.resource_id = ANY(v_ids) OR a.command_id = ANY(v_commands)
          OR a.detail::text ~* v_pattern);
  UPDATE outbox_jobs o
     SET payload = app_without_words(o.payload), last_error = NULL, lease_until = NULL,
         status = CASE WHEN o.status IN ('pending', 'leased') THEN 'succeeded' ELSE o.status END,
         updated_at = now()
   WHERE o.organization_id = v_org
     AND (o.command_id = ANY(v_commands) OR o.payload::text ~* v_pattern);
  UPDATE commands c SET payload = '{}'::jsonb, rejection_reason = NULL
   WHERE c.id = ANY(v_commands);

  -- Model jobs. A batch of claim statements also carries other claims: those are kept, and a
  -- batch somebody holds is handed out again without the erased ones.
  v_jobs := ARRAY(SELECT j.id FROM ai_jobs j
                   WHERE j.organization_id = v_org AND j.payload::text ~* v_pattern);
  UPDATE ai_job_attempts t SET result = NULL, error_message = NULL
   WHERE t.ai_job_id = ANY(v_jobs);
  UPDATE ai_jobs j
     SET payload = jsonb_set(j.payload, '{claims}', (
           SELECT COALESCE(jsonb_agg(k.value), '[]'::jsonb)
             FROM jsonb_array_elements(j.payload -> 'claims') k
            WHERE NOT ((k.value ->> 'claim_id')::uuid = ANY(v_erased)))),
         status = CASE WHEN j.status = 'leased' THEN 'pending' ELSE j.status END,
         lease_until = NULL, last_error = NULL, updated_at = now()
   WHERE j.id = ANY(v_jobs) AND j.job_type = 'extract_entities';
  UPDATE ai_jobs j
     SET payload = app_without_words(j.payload), last_error = NULL, lease_until = NULL,
         status = CASE WHEN j.status IN ('pending', 'leased') THEN 'cancelled' ELSE j.status END,
         updated_at = now()
   WHERE j.id = ANY(v_jobs)
     AND (j.job_type <> 'extract_entities' OR jsonb_array_length(j.payload -> 'claims') = 0);

  DELETE FROM context_requests r
   WHERE r.organization_id = v_org AND (
     r.task ~* v_pattern
     OR r.id IN (SELECT c.request_id FROM context_compilations c
                  WHERE c.organization_id = v_org AND (
                    c.content::text ~* v_pattern
                    OR c.id IN (SELECT i.compilation_id FROM context_items i
                                 WHERE i.object_id = ANY(v_ids)))));
  DELETE FROM notifications n
   WHERE n.organization_id = v_org
     AND (n.subject_id = ANY(v_ids) OR n.dedupe_key ~* v_pattern);

  UPDATE upload_sessions u
     SET title = NULL, intent = '{}'::jsonb, declared_hash = NULL, evidence_id = NULL,
         status = 'completed', updated_at = now()
   WHERE u.id = ANY(v_uploads);

  -- Claims that stay.
  UPDATE claims c
     SET needs_review_reason = 'One of its sources was deleted.', needs_review_since = now(),
         needs_review_origin = NULL, updated_at = now()
   WHERE c.id = ANY(v_flagged);
  UPDATE claims c
     SET needs_review_reason = 'A claim this one depends on was deleted with its source.',
         needs_review_origin = NULL, updated_at = now()
   WHERE c.needs_review_origin = ANY(v_erased) AND c.id <> ALL(v_erased);
  -- A row that also names another note keeps that half. What pointed into this one is cleared,
  -- and so is the excerpt, which may quote it. The rest of the rows go.
  UPDATE claim_support s
     SET excerpt = NULL,
         evidence_id = NULLIF(s.evidence_id, p_evidence_id),
         segment_id = CASE WHEN s.segment_id = ANY(v_segments) THEN NULL ELSE s.segment_id END,
         observation_id = CASE WHEN s.observation_id = ANY(v_observations) THEN NULL
                               ELSE s.observation_id END,
         source_hash = CASE WHEN s.evidence_id = p_evidence_id THEN NULL ELSE s.source_hash END,
         source_corrected_at = CASE WHEN s.evidence_id = p_evidence_id THEN NULL
                                    ELSE s.source_corrected_at END,
         source_meaning_changed = s.source_meaning_changed
           AND s.evidence_id IS DISTINCT FROM p_evidence_id
   WHERE (s.evidence_id = p_evidence_id OR s.segment_id = ANY(v_segments)
          OR s.observation_id = ANY(v_observations))
     AND s.id IN (SELECT n.support_id FROM app_support_notes() n
                    JOIN evidence e ON e.id = n.note_id AND e.deleted_at IS NULL
                   WHERE n.note_id <> p_evidence_id);
  DELETE FROM claim_support s
   WHERE s.evidence_id = p_evidence_id OR s.segment_id = ANY(v_segments)
      OR (s.evidence_id IS NULL AND s.segment_id IS NULL
          AND s.observation_id = ANY(v_observations));

  DELETE FROM relations r WHERE r.claim_id = ANY(v_erased);
  DELETE FROM claims c WHERE c.id = ANY(v_erased);
  DELETE FROM entities n WHERE n.id = ANY(v_entities);
  DELETE FROM observations o WHERE o.id = ANY(v_observations);
  DELETE FROM intents i WHERE i.evidence_id = p_evidence_id;
  DELETE FROM artifacts a WHERE a.evidence_id = p_evidence_id;
  DELETE FROM evidence e WHERE e.id = p_evidence_id;

  -- The file goes after the commit (brain-worker), and only once nothing else holds it.
  DELETE FROM objects o
   WHERE o.space_id = v_space AND o.content_hash = v_hash
     AND NOT EXISTS (SELECT 1 FROM evidence e
                      WHERE e.space_id = v_space AND e.content_hash = v_hash);
  IF FOUND THEN
    INSERT INTO outbox_jobs (organization_id, space_id, job_type, payload, max_attempts)
    VALUES (v_org, v_space, 'object.remove', jsonb_build_object('content_hash', v_hash),
            2147483647);
  END IF;

  RETURN QUERY SELECT v_erased, v_flagged, v_missions;
END;
$$;

-- Objects are one file for the whole installation, whoever's row names it.
CREATE FUNCTION app_object_in_use(p_content_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM objects o WHERE o.content_hash = p_content_hash)
$$;

REVOKE EXECUTE ON FUNCTION app_without_words(jsonb, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_support_notes() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_note_claims(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_can_delete_note(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_lock_note(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_erase_note(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_object_in_use(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_support_notes() TO robbie_app;
GRANT EXECUTE ON FUNCTION app_note_claims(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_can_delete_note(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_lock_note(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_erase_note(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION app_object_in_use(text) TO robbie_worker;
