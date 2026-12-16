-- 0021 — attention: notifications and the interruption budget (spec §5.1 "Attention —
-- Triggers, notificaciones y presupuesto de interrupción").
--
-- The module is named for the scarce resource. A brain that can reach a person's phone can
-- also ruin their afternoon, so the design question is not "how do we deliver" but "what has
-- earned an interruption" — and the answer has to be the server's, made once and recorded,
-- rather than each client's, made differently.
--
-- Hence two columns that would otherwise look redundant: `interrupt` and `interrupt_reason`.
-- A notification always lands in the inbox. Whether it also buzzes is a separate decision,
-- taken against the person's stated budget at the moment it was created, and written down so
-- that "why didn't I hear about this" has an answer months later.

CREATE TABLE notifications (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Nullable: some things worth saying are about the installation rather than a space.
  space_id         uuid REFERENCES spaces(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  kind             text NOT NULL,
  priority         text NOT NULL DEFAULT 'normal'
                     CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  title            text NOT NULL,
  body             text,

  -- What to open when it is tapped. Deliberately loose (no FK): a notification about a thing
  -- that has since been deleted should still be readable, saying what it said at the time.
  subject_type     text CHECK (subject_type IS NULL OR
                               subject_type IN ('evidence', 'mission', 'claim', 'open_loop')),
  subject_id       uuid,

  -- The interruption budget's verdict, recorded rather than recomputed (§5.1).
  interrupt        boolean NOT NULL DEFAULT true,
  interrupt_reason text,

  -- Idempotence for the emitters. A transcript that completes twice, or a worker retrying its
  -- completion call, must not produce two notifications.
  dedupe_key       text,

  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  read_at          timestamptz,
  dismissed_at     timestamptz
);

CREATE UNIQUE INDEX notifications_dedupe
  ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- The inbox query, which is the only one any interface makes.
CREATE INDEX notifications_inbox
  ON notifications (user_id, organization_id, created_at DESC)
  WHERE read_at IS NULL AND dismissed_at IS NULL;

-- Counting recent interruptions is how the budget is enforced, so it gets its own index.
CREATE INDEX notifications_interruptions
  ON notifications (user_id, created_at DESC) WHERE interrupt;

-- What the person has said about being interrupted.
--
-- Per user and not per organization: a phone buzzing at 03:00 does not become acceptable
-- because the notification came from a different tenant.
CREATE TABLE attention_preferences (
  user_id                     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  -- Wall-clock, in the person's own zone, because "not at night" is a statement about their
  -- night. Stored as two times plus a zone rather than as UTC, so it survives a move and the
  -- twice-yearly clock change without meaning something different afterwards.
  quiet_from                  time,
  quiet_to                    time,
  time_zone                   text NOT NULL DEFAULT 'UTC',
  -- 0 disables interruptions entirely without disabling the inbox.
  max_interruptions_per_hour  integer NOT NULL DEFAULT 4
                                CHECK (max_interruptions_per_hour >= 0),
  min_priority                text NOT NULL DEFAULT 'normal'
                                CHECK (min_priority IN ('low', 'normal', 'high', 'urgent')),
  -- Urgent still gets through a quiet hour. Someone who wants total silence sets this false; the
  -- default is that "urgent" means something.
  urgent_overrides_quiet      boolean NOT NULL DEFAULT true,
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attention_quiet_hours_are_paired
    CHECK ((quiet_from IS NULL) = (quiet_to IS NULL))
);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE  ROW LEVEL SECURITY;
ALTER TABLE attention_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE attention_preferences FORCE  ROW LEVEL SECURITY;

-- A notification is addressed to one person. Space membership does not enter into reading it:
-- being able to read the space a notification is about is not the same as being its recipient.
CREATE POLICY notifications_read ON notifications FOR SELECT
  USING (user_id = app_current_user_id() AND organization_id = app_current_organization_id());

-- Marking read and dismissing are the only mutations an interface performs. The predicate is
-- repeated in WITH CHECK so an update cannot re-address a notification to someone else.
CREATE POLICY notifications_update ON notifications FOR UPDATE
  USING (user_id = app_current_user_id() AND organization_id = app_current_organization_id())
  WITH CHECK (user_id = app_current_user_id() AND organization_id = app_current_organization_id());

-- No INSERT policy: notifications are written by `notify_user` below and by nothing else.
-- Creation is a system act with its own authorization rules, and an emitter runs in a
-- transaction whose app.user_id is the *recipient's* absent — a worker completing a job has
-- no user context at all. An INSERT policy permissive enough for that path would be
-- permissive enough to address a notification to anyone.

CREATE POLICY attention_preferences_own ON attention_preferences FOR ALL
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

-- Create a notification, having checked that the recipient is entitled to it.
--
-- SECURITY DEFINER because the emitters run without user context; the checks that RLS would
-- have made are therefore made here, explicitly:
--   * the recipient must belong to the organization;
--   * if the notification names a space, the recipient must be able to read that space.
--
-- The second is the one that matters. Without it, a notification is a side channel: a title
-- saying "Your recording about the Q3 layoffs is ready" delivered to someone who cannot read
-- that space leaks the thing the space was protecting (§8.4 — errors and metrics must not
-- reveal that another tenant's object exists, and neither must notifications).
CREATE OR REPLACE FUNCTION notify_user(
  p_organization_id   uuid,
  p_space_id          uuid,
  p_user_id           uuid,
  p_kind              text,
  p_priority          text,
  p_title             text,
  p_body              text,
  p_subject_type      text,
  p_subject_id        uuid,
  p_dedupe_key        text,
  p_interrupt         boolean,
  p_interrupt_reason  text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM 1 FROM organization_memberships om
   WHERE om.organization_id = p_organization_id AND om.user_id = p_user_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_space_id IS NOT NULL
     AND NOT has_space_permission(p_user_id, p_space_id, 'read') THEN
    RETURN NULL;
  END IF;

  INSERT INTO notifications (organization_id, space_id, user_id, kind, priority, title, body,
                             subject_type, subject_id, dedupe_key, interrupt, interrupt_reason)
  VALUES (p_organization_id, p_space_id, p_user_id, p_kind, p_priority, p_title, p_body,
          p_subject_type, p_subject_id, p_dedupe_key, p_interrupt, p_interrupt_reason)
  ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- Everything the interruption decision needs, in one read.
--
-- The decision itself is a pure function in @robbie-brain/domain rather than SQL: it is the kind of
-- rule that wants a table of examples asserting what happens at 22:59 and 23:01, and a plpgsql
-- body is a poor place to keep one.
CREATE OR REPLACE FUNCTION attention_state(p_user_id uuid)
RETURNS TABLE (
  quiet_from                  time,
  quiet_to                    time,
  time_zone                   text,
  max_interruptions_per_hour  integer,
  min_priority                text,
  urgent_overrides_quiet      boolean,
  interruptions_last_hour     integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    p.quiet_from,
    p.quiet_to,
    COALESCE(p.time_zone, 'UTC'),
    COALESCE(p.max_interruptions_per_hour, 4),
    COALESCE(p.min_priority, 'normal'),
    COALESCE(p.urgent_overrides_quiet, true),
    (SELECT count(*)::integer FROM notifications n
      WHERE n.user_id = p_user_id
        AND n.interrupt
        AND n.created_at > now() - interval '1 hour')
  FROM (SELECT p_user_id AS user_id) AS me
  LEFT JOIN attention_preferences p ON p.user_id = me.user_id;
$$;

REVOKE EXECUTE ON FUNCTION notify_user(uuid, uuid, uuid, text, text, text, text, text, uuid,
                                       text, boolean, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION attention_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notify_user(uuid, uuid, uuid, text, text, text, text, text, uuid,
                                      text, boolean, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION attention_state(uuid) TO robbie_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO robbie_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON attention_preferences TO robbie_app;
