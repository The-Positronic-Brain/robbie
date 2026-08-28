-- 0009 — missions (spec §9.5, Epic F).
--
-- §1 keeps "misiones vivas como unidad de trabajo" from the original design. A mission is not
-- a project or a task list: it is a unit of *continuity*, the thing an agent picks up in the
-- middle and a person resumes weeks later. That is why it carries a definition of done, an
-- explicit state, and a revision — and why decisions and open loops hang off it rather than
-- living in someone's memory of the conversation.

-- What someone wants, before it is a mission. Kept separate because most intents never become
-- missions, and discarding them would lose the record that the wish existed (§9.5).
CREATE TABLE intents (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  statement        text NOT NULL,
  evidence_id      uuid REFERENCES evidence(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','promoted','declined','merged')),
  promoted_to      uuid,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  source_type      text NOT NULL DEFAULT 'user'
                     CHECK (source_type IN ('user','device','connector','model','system','import')),
  source_id        uuid,
  confidence       real,
  review_state     text NOT NULL DEFAULT 'proposed'
                     CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                             'retracted','superseded')),
  sensitivity      text NOT NULL DEFAULT 'internal'
                     CHECK (sensitivity IN ('public','internal','confidential','secret')),
  schema_version   integer NOT NULL DEFAULT 1,
  deleted_at       timestamptz,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE missions (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id            uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  intent_id           uuid REFERENCES intents(id) ON DELETE SET NULL,
  title               text NOT NULL,
  objective           text NOT NULL,
  -- §26 requires a mission to carry a Definition of Done. Without it "finished" is an
  -- opinion, and an outcome cannot be checked against anything.
  definition_of_done  text,
  state               text NOT NULL DEFAULT 'draft'
                        CHECK (state IN ('draft','active','blocked','review','done','abandoned')),
  state_reason        text,
  priority            integer NOT NULL DEFAULT 0,
  due_at              timestamptz,
  closed_at           timestamptz,

  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  valid_from          timestamptz,
  valid_to            timestamptz,
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  source_type         text NOT NULL DEFAULT 'user'
                        CHECK (source_type IN ('user','device','connector','model','system','import')),
  source_id           uuid,
  review_state        text NOT NULL DEFAULT 'accepted'
                        CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                                'retracted','superseded')),
  sensitivity         text NOT NULL DEFAULT 'internal'
                        CHECK (sensitivity IN ('public','internal','confidential','secret')),
  retention_policy_id uuid,
  schema_version      integer NOT NULL DEFAULT 1,
  content_hash        text,
  deleted_at          timestamptz,
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,

  CONSTRAINT missions_closed_has_reason
    CHECK (state NOT IN ('done','abandoned') OR closed_at IS NOT NULL)
);

ALTER TABLE intents
  ADD CONSTRAINT intents_promoted_to_mission
  FOREIGN KEY (promoted_to) REFERENCES missions(id) ON DELETE SET NULL;

-- Claims may belong to a mission; the FK could only be added once missions existed.
ALTER TABLE claims
  ADD CONSTRAINT claims_mission_fk
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE SET NULL;

CREATE TABLE mission_members (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  mission_id  uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  -- An agent is a first-class participant: §26 requires handing a mission between two agents,
  -- which means "who is working on this" cannot be a user-only column.
  service_principal_id uuid REFERENCES service_principals(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'contributor'
                CHECK (role IN ('owner','contributor','reviewer','observer')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mission_members_one_subject
    CHECK ((user_id IS NULL) <> (service_principal_id IS NULL))
);
CREATE UNIQUE INDEX idx_mission_members_user
  ON mission_members (mission_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_mission_members_sp
  ON mission_members (mission_id, service_principal_id) WHERE service_principal_id IS NOT NULL;

CREATE TABLE mission_links (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The source mission's space. §3.5 admits no exceptions: a link between two missions is
  -- itself an object, so it belongs to exactly one space like everything else.
  space_id          uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  source_mission_id uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  target_mission_id uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  link_type         text NOT NULL
                      CHECK (link_type IN ('blocks','relates_to','subtask_of','supersedes')),
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mission_links_no_self CHECK (source_mission_id <> target_mission_id),
  UNIQUE (source_mission_id, target_mission_id, link_type)
);

-- A decision and the alternatives that lost. §1: the journey is evidence → decision → action
-- → outcome → learning, and a decision without its rejected options teaches nothing later.
CREATE TABLE decisions (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id          uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id        uuid REFERENCES missions(id) ON DELETE CASCADE,
  title             text NOT NULL,
  statement         text NOT NULL,
  rationale         text,
  status            text NOT NULL DEFAULT 'decided'
                      CHECK (status IN ('proposed','decided','superseded','reverted')),
  decided_at        timestamptz NOT NULL DEFAULT now(),
  -- Who decided, and whether that was a person or an agent (§0.5: never hide which acted).
  decided_by        uuid REFERENCES users(id),
  decided_by_sp     uuid REFERENCES service_principals(id),
  superseded_by     uuid REFERENCES decisions(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  source_type       text NOT NULL DEFAULT 'user'
                      CHECK (source_type IN ('user','device','connector','model','system','import')),
  source_id         uuid,
  review_state      text NOT NULL DEFAULT 'accepted'
                      CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                              'retracted','superseded')),
  sensitivity       text NOT NULL DEFAULT 'internal'
                      CHECK (sensitivity IN ('public','internal','confidential','secret')),
  schema_version    integer NOT NULL DEFAULT 1,
  deleted_at        timestamptz,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE decision_options (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  decision_id  uuid NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  label        text NOT NULL,
  description  text,
  chosen       boolean NOT NULL DEFAULT false,
  rejected_because text,
  ordinal      integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The plan graph (§9.5, F04). Kept as nodes and edges rather than a nested structure so a plan
-- can be a DAG — the shape real work actually has.
CREATE TABLE plan_nodes (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id       uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  title            text NOT NULL,
  detail           text,
  state            text NOT NULL DEFAULT 'pending'
                     CHECK (state IN ('pending','active','blocked','done','skipped')),
  ordinal          integer NOT NULL DEFAULT 0,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);

CREATE TABLE plan_edges (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  mission_id   uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  source_id    uuid NOT NULL REFERENCES plan_nodes(id) ON DELETE CASCADE,
  target_id    uuid NOT NULL REFERENCES plan_nodes(id) ON DELETE CASCADE,
  edge_type    text NOT NULL DEFAULT 'precedes'
                 CHECK (edge_type IN ('precedes','blocks','refines')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_edges_no_self CHECK (source_id <> target_id),
  UNIQUE (source_id, target_id, edge_type)
);

-- Unresolved questions and waiting-ons. The reason resuming a mission is cheap: §26 measures
-- the system by "tiempo de reanudación", and open loops are what you would otherwise have to
-- reconstruct by rereading everything.
CREATE TABLE open_loops (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id       uuid REFERENCES missions(id) ON DELETE CASCADE,
  question         text NOT NULL,
  loop_type        text NOT NULL DEFAULT 'question'
                     CHECK (loop_type IN ('question','waiting_on','risk','follow_up')),
  status           text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','answered','dropped')),
  answer           text,
  blocked_on       text,
  due_at           timestamptz,
  answered_at      timestamptz,
  answered_by      uuid REFERENCES users(id),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CONSTRAINT open_loops_answered_has_answer
    CHECK (status <> 'answered' OR answer IS NOT NULL)
);

-- Things the work produced (§9.5, F06).
CREATE TABLE artifacts (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id       uuid REFERENCES missions(id) ON DELETE CASCADE,
  name             text NOT NULL,
  artifact_type    text NOT NULL DEFAULT 'document'
                     CHECK (artifact_type IN ('document','code','commit','file','link','dataset')),
  uri              text,
  evidence_id      uuid REFERENCES evidence(id) ON DELETE SET NULL,
  content_hash     text,
  version          integer NOT NULL DEFAULT 1,
  -- Which agent or person produced it. §26 requires two different agents to advance one
  -- mission, so attribution has to survive the handoff.
  produced_by      uuid REFERENCES users(id),
  produced_by_sp   uuid REFERENCES service_principals(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- A verifiable result. §1: "aprendizaje evaluado por resultados" — this is the table that
-- makes that possible, which is why it records how the result was verified, not just what it was.
CREATE TABLE outcomes (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id          uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  mission_id        uuid REFERENCES missions(id) ON DELETE CASCADE,
  decision_id       uuid REFERENCES decisions(id) ON DELETE SET NULL,
  statement         text NOT NULL,
  result            text NOT NULL
                      CHECK (result IN ('success','partial','failure','inconclusive')),
  verified_by       text NOT NULL DEFAULT 'user_assertion'
                      CHECK (verified_by IN ('user_assertion','automated_check','external_receipt')),
  verification_note text,
  measured_at       timestamptz NOT NULL DEFAULT now(),
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  source_type       text NOT NULL DEFAULT 'user'
                      CHECK (source_type IN ('user','device','connector','model','system','import')),
  review_state      text NOT NULL DEFAULT 'accepted'
                      CHECK (review_state IN ('proposed','tentative','accepted','rejected',
                                              'retracted','superseded')),
  sensitivity       text NOT NULL DEFAULT 'internal'
                      CHECK (sensitivity IN ('public','internal','confidential','secret')),
  schema_version    integer NOT NULL DEFAULT 1,
  deleted_at        timestamptz,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_intents_space ON intents (organization_id, space_id) WHERE status = 'open';
CREATE INDEX idx_missions_space ON missions (organization_id, space_id);
CREATE INDEX idx_missions_state ON missions (space_id, state) WHERE deleted_at IS NULL;
CREATE INDEX idx_missions_due ON missions (due_at) WHERE state IN ('active','blocked');
CREATE INDEX idx_mission_links_source ON mission_links (source_mission_id);
CREATE INDEX idx_decisions_mission ON decisions (mission_id, decided_at DESC);
CREATE INDEX idx_decision_options_decision ON decision_options (decision_id, ordinal);
CREATE INDEX idx_plan_nodes_mission ON plan_nodes (mission_id, ordinal);
CREATE INDEX idx_plan_edges_mission ON plan_edges (mission_id);
CREATE INDEX idx_open_loops_mission ON open_loops (mission_id) WHERE status = 'open';
CREATE INDEX idx_artifacts_mission ON artifacts (mission_id);
CREATE INDEX idx_outcomes_mission ON outcomes (mission_id);
