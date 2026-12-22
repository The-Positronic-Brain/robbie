import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  canonicalize,
  contextCacheKey,
  diffSections,
  estimateJsonTokens,
  estimateTokens,
  manifestHash,
  normaliseStatement,
  planBudget,
  type BudgetSection,
  type ManifestEntry,
} from '@robbie-brain/domain';
import {
  CONTEXT_SECTIONS,
  type ContextIR,
  type ContextPack,
  type ContextRequest,
  type LinkedNoteContextClaim,
  type SourceType,
} from '@robbie-brain/contracts';
import { badRequest, notFound, scopeRequired } from '../../../platform/problem.js';
import { missionRevision } from '../../missions/application/revision.js';
import { renderMarkdown, renderMobile } from '../domain/render.js';

/**
 * The Context Compiler (spec §13.3).
 *
 * Its job, in order:
 *   - retrieve the objects (RLS does the permission check, again)
 *   - resolve validity — retracted and superseded claims must not appear (§28)
 *   - surface contradictions rather than silently picking a side (§3.4)
 *   - allocate the token budget per section, dropping by priority
 *   - keep citations
 *   - produce a stable manifest
 *   - adapt the format
 *   - record exactly what the consumer received
 *   - return a delta when the consumer already knows a revision
 *
 * The last two are what make agent handoff work (§26): a second agent asks for the same
 * mission, gets the same state, and does not re-read history to get it.
 */

export interface CompilerContext {
  userId: string | null;
  organizationId: string;
  servicePrincipalId?: string | null;
}

const SECTION_PRIORITY: Record<string, number> = Object.fromEntries(
  CONTEXT_SECTIONS.map((name, index) => [name, index]),
);

/** Losing these makes a pack useless rather than merely thinner. */
/** Fields that live and die with a section: dropping the section drops them too. */
const COMPANIONS: Record<string, string> = {
  constraints: 'constraints_in_doubt',
  relevant_procedures: 'procedures_in_doubt',
};

/** Counts review-flagged items a section holds, so truncating it can say what was lost. */
function contestedCount(ir: ContextIR, section: string): number {
  switch (section) {
    case 'verified_claims':
    case 'uncertain_claims':
      return ir[section].filter((c) => c.needs_review_reason).length;
    case 'constraints':
      return ir.constraints_in_doubt?.length ?? 0;
    case 'relevant_procedures':
      return ir.procedures_in_doubt?.length ?? 0;
    default:
      return 0;
  }
}

const REQUIRED_SECTIONS = new Set(['objective', 'definition_of_done', 'current_state']);

/**
 * What this consumer may do (§13.2, §16.3).
 *
 * Level 0 and 1 actions only. §16.3 puts anything that changes the world outside — messages,
 * repositories, lights — at level 2 or above, which requires a grant and an approval that no
 * context pack can confer. Stating the prohibitions explicitly matters: an agent reasons
 * about what it was told, and an absent capability is invisible where a stated one is not.
 */
function actionsFor(consumerType: string): { allowed: string[]; forbidden: string[] } {
  const allowed = [
    'brain_search',
    'brain_get',
    'brain_context',
    'brain_timeline',
    'brain_capture',
    'brain_propose_claim',
    'brain_record_decision',
    'brain_report_outcome',
  ];
  const forbidden = [
    'accept_claim_without_human_review',
    'retract_claim',
    'execute_action',
    'modify_permissions',
    'read_other_spaces',
    'alter_audit_trail',
  ];
  // A human consumer reviewing in the UI can accept claims; an agent cannot (§3.4).
  if (consumerType === 'human') {
    allowed.push('accept_claim', 'correct_claim');
  }
  return { allowed, forbidden };
}

interface LoadedContext {
  ir: ContextIR;
  manifest: ManifestEntry[];
  /** Per-object rows for `context_items`, so provenance survives the compilation. */
  items: { section: string; objectType: string; objectId: string; contentHash: string | null }[];
  /**
   * Claims that come from linked notes (ADR 0027), best first. Kept out of `ir`, `manifest` and
   * `items` until the budget has said how many of them there is room for.
   */
  linked: { claim: LinkedNoteContextClaim; contentHash: string | null }[];
}

/** The section filled from what the budget has left, never at another one's expense. */
const LINKED = 'linked_note_claims';
const MAX_LINKED_CLAIMS = 500;

async function loadMissionContext(
  client: TenantClient,
  missionId: string,
  allowedSensitivity: readonly string[],
  consumerType: string,
): Promise<LoadedContext> {
  const mission = await client.query<{
    id: string;
    title: string;
    objective: string;
    definition_of_done: string | null;
    state: string;
    updated_at: string;
    content_hash: string | null;
  }>(
    `SELECT id, title, objective, definition_of_done, state, updated_at, content_hash
     FROM missions WHERE id = $1 AND deleted_at IS NULL`,
    [missionId],
  );
  const row = mission.rows[0];
  if (!row) throw notFound();

  const manifest: ManifestEntry[] = [
    { objectType: 'mission', objectId: row.id, contentHash: row.content_hash },
  ];
  const items: LoadedContext['items'] = [
    {
      section: 'current_state',
      objectType: 'mission',
      objectId: row.id,
      contentHash: row.content_hash,
    },
  ];

  /**
   * Believed claims. The predicate mirrors `isCurrentlyBelieved` in @robbie-brain/domain: three
   * separate ways a claim stops holding, and §28 requires a retracted premise to be gone from
   * the next context pack.
   *
   * Claims flagged for review ARE included, carrying their reason. ADR 0012: a flag
   * propagates doubt, not falsehood, and hiding a doubtful claim would leave the agent acting
   * on an incomplete picture rather than a cautious one.
   */
  const verified = await client.query<{
    id: string;
    statement: string;
    claim_type: string;
    confidence: number | null;
    needs_review_reason: string | null;
    content_hash: string | null;
  }>(
    `SELECT id, statement, claim_type, confidence, needs_review_reason, content_hash
     FROM claims
     WHERE mission_id = $1
       AND deleted_at IS NULL
       AND retracted_at IS NULL
       AND superseded_by IS NULL
       AND review_state = 'accepted'
       AND sensitivity = ANY($2::text[])
       AND (valid_from IS NULL OR valid_from <= now())
       AND (valid_to IS NULL OR valid_to > now())
     ORDER BY confidence DESC NULLS LAST, created_at`,
    [missionId, allowedSensitivity],
  );

  const uncertain = await client.query<{
    id: string;
    statement: string;
    claim_type: string;
    confidence: number | null;
    needs_review_reason: string | null;
    content_hash: string | null;
  }>(
    // A proposal read from words a person has since corrected says so (ADR 0028).
    `SELECT id, statement, claim_type, confidence, content_hash,
            CASE WHEN needs_review_reason IS NULL AND EXISTS (
                   SELECT 1 FROM claim_support s
                    WHERE s.claim_id = claims.id AND s.deleted_at IS NULL
                      AND s.source_corrected_at IS NOT NULL)
                 THEN 'The note this was read from has been corrected since.'
                 ELSE needs_review_reason END AS needs_review_reason
     FROM claims
     WHERE mission_id = $1
       AND deleted_at IS NULL
       AND retracted_at IS NULL
       AND superseded_by IS NULL
       AND review_state IN ('proposed', 'tentative')
       AND sensitivity = ANY($2::text[])
     ORDER BY created_at`,
    [missionId, allowedSensitivity],
  );

  /**
   * Accepted claims of the notes a person linked to this mission (ADR 0027).
   *
   * The same conditions the mission's own believed claims meet, and the note must be one this
   * consumer may see as well: a claim is not a way around the ceiling on its source. Proposals of
   * a linked note are not here at all. Linking a note accepts nothing, and an agent handed them
   * would be reading what no person has looked at.
   */
  const linked = await client.query<
    (typeof verified.rows)[number] & { from_linked_notes: string[] }
  >(
    `SELECT c.id, c.statement, c.claim_type, c.confidence, c.needs_review_reason, c.content_hash,
            array_agg(DISTINCT e.id ORDER BY e.id) AS from_linked_notes
     FROM mission_evidence l
     JOIN evidence e ON e.id = l.evidence_id AND e.deleted_at IS NULL
       AND e.sensitivity = ANY($2::text[])
     JOIN claim_support s ON s.evidence_id = e.id AND s.deleted_at IS NULL
       AND s.support_type = 'supports'
     JOIN claims c ON c.id = s.claim_id
     WHERE l.mission_id = $1 AND l.standing = 'confirmed'
       AND c.mission_id IS DISTINCT FROM $1
       AND c.deleted_at IS NULL
       AND c.retracted_at IS NULL
       AND c.superseded_by IS NULL
       AND c.review_state = 'accepted'
       AND c.sensitivity = ANY($2::text[])
       AND (c.valid_from IS NULL OR c.valid_from <= now())
       AND (c.valid_to IS NULL OR c.valid_to > now())
     GROUP BY c.id
     ORDER BY c.confidence DESC NULLS LAST, c.created_at, c.id
     LIMIT ${MAX_LINKED_CLAIMS}`,
    [missionId, allowedSensitivity],
  );

  const claimIds = [...verified.rows, ...uncertain.rows, ...linked.rows].map((c) => c.id);
  const support = await client.query<{
    claim_id: string;
    evidence_id: string | null;
    segment_id: string | null;
    source_type: SourceType | null;
  }>(
    // The evidence's provenance rides along (ADR 0024). LEFT JOIN: a citation whose evidence
    // this caller cannot read still names it, as before, just without a source.
    `SELECT cs.claim_id, cs.evidence_id, cs.segment_id, e.source_type
     FROM claim_support cs LEFT JOIN evidence e ON e.id = cs.evidence_id
     WHERE cs.claim_id = ANY($1::uuid[]) AND cs.deleted_at IS NULL
       AND cs.support_type = 'supports'`,
    [claimIds.length > 0 ? claimIds : [null]],
  );
  const citationsByClaim = new Map<
    string,
    { evidence_id: string; segment_id: string | null; source_type?: SourceType }[]
  >();
  for (const s of support.rows) {
    if (!s.evidence_id) continue;
    const list = citationsByClaim.get(s.claim_id) ?? [];
    list.push({
      evidence_id: s.evidence_id,
      segment_id: s.segment_id,
      ...(s.source_type ? { source_type: s.source_type } : {}),
    });
    citationsByClaim.set(s.claim_id, list);
  }

  const asContextClaim = (c: (typeof verified.rows)[number]) => ({
    id: c.id,
    statement: c.statement,
    claim_type: c.claim_type,
    confidence: c.confidence,
    needs_review_reason: c.needs_review_reason,
    citations: citationsByClaim.get(c.id) ?? [],
  });
  const toContextClaim = (c: (typeof verified.rows)[number], section: string) => {
    manifest.push({ objectType: 'claim', objectId: c.id, contentHash: c.content_hash });
    items.push({ section, objectType: 'claim', objectId: c.id, contentHash: c.content_hash });
    return asContextClaim(c);
  };

  // The same sentence accepted twice, once for the mission and once from a note, is said once. A
  // copy that is in doubt is kept: dropping it would hide the doubt.
  const said = new Set(verified.rows.map((c) => normaliseStatement(c.statement)));
  const fromLinkedNotes = linked.rows.filter((c) => {
    if (c.needs_review_reason) return true;
    const statement = normaliseStatement(c.statement);
    if (said.has(statement)) return false;
    said.add(statement);
    return true;
  });

  const contradictions = await client.query<{
    id: string;
    a_id: string;
    a_statement: string;
    b_id: string;
    b_statement: string;
    note: string | null;
  }>(
    // A side above the ceiling is withheld, not the contradiction: dropping the whole row would
    // let an agent act on the visible claim without knowing it is disputed. The hidden side
    // contributes neither its id nor its text — only the fact that a dispute exists.
    `SELECT c.id,
            CASE WHEN a.sensitivity = ANY($2::text[]) THEN a.id
                 ELSE '00000000-0000-0000-0000-000000000000'::uuid END AS a_id,
            CASE WHEN a.sensitivity = ANY($2::text[]) THEN a.statement
                 ELSE '[withheld: above this consumer''s sensitivity ceiling]' END AS a_statement,
            CASE WHEN b.sensitivity = ANY($2::text[]) THEN b.id
                 ELSE '00000000-0000-0000-0000-000000000000'::uuid END AS b_id,
            CASE WHEN b.sensitivity = ANY($2::text[]) THEN b.statement
                 ELSE '[withheld: above this consumer''s sensitivity ceiling]' END AS b_statement,
            CASE WHEN a.sensitivity = ANY($2::text[]) AND b.sensitivity = ANY($2::text[])
                 THEN c.note ELSE NULL END AS note
     FROM claim_contradictions c
     JOIN claims a ON a.id = c.claim_a_id
     JOIN claims b ON b.id = c.claim_b_id
     WHERE c.status = 'open'
       AND (a.mission_id = $1 OR b.mission_id = $1 OR a.id = ANY($3::uuid[]) OR b.id = ANY($3::uuid[]))
       AND a.deleted_at IS NULL AND b.deleted_at IS NULL
       AND (a.sensitivity = ANY($2::text[]) OR b.sensitivity = ANY($2::text[]))
     ORDER BY c.created_at`,
    [missionId, allowedSensitivity, linked.rows.map((c) => c.id)],
  );

  const decisions = await client.query<{
    id: string;
    title: string;
    statement: string;
    rationale: string | null;
    decided_at: string;
  }>(
    `SELECT id, title, statement, rationale, decided_at FROM decisions
     WHERE mission_id = $1 AND status = 'decided' AND deleted_at IS NULL
       AND sensitivity = ANY($2::text[])
     ORDER BY decided_at DESC LIMIT 25`,
    [missionId, allowedSensitivity],
  );
  const decisionIds = decisions.rows.map((d) => d.id);
  const options = await client.query<{
    decision_id: string;
    label: string;
    rejected_because: string | null;
  }>(
    `SELECT decision_id, label, rejected_because FROM decision_options
     WHERE decision_id = ANY($1::uuid[]) AND chosen = false ORDER BY ordinal`,
    [decisionIds.length > 0 ? decisionIds : [null]],
  );
  const optionsByDecision = new Map<string, { label: string; rejected_because: string | null }[]>();
  for (const o of options.rows) {
    const list = optionsByDecision.get(o.decision_id) ?? [];
    list.push({ label: o.label, rejected_because: o.rejected_because });
    optionsByDecision.set(o.decision_id, list);
  }

  const openLoops = await client.query<{
    id: string;
    question: string;
    loop_type: string;
    blocked_on: string | null;
  }>(
    `SELECT id, question, loop_type, blocked_on FROM open_loops
     WHERE mission_id = $1 AND status = 'open' AND deleted_at IS NULL
     ORDER BY COALESCE(due_at, 'infinity'::timestamptz), created_at`,
    [missionId],
  );

  const artifacts = await client.query<{
    id: string;
    name: string;
    artifact_type: string;
    uri: string | null;
  }>(
    `SELECT id, name, artifact_type, uri FROM artifacts
     WHERE mission_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 25`,
    [missionId],
  );

  // Constraints are claims of type `constraint` — they are beliefs like any other, and
  // modelling them separately would mean a constraint could not be corrected or retracted.
  const constraints = await client.query<{
    id: string;
    statement: string;
    needs_review_reason: string | null;
  }>(
    `SELECT id, statement, needs_review_reason FROM claims
     WHERE mission_id = $1 AND claim_type = 'constraint' AND review_state = 'accepted'
       AND retracted_at IS NULL AND superseded_by IS NULL AND deleted_at IS NULL
       AND sensitivity = ANY($2::text[])
       AND (valid_from IS NULL OR valid_from <= now()) AND (valid_to IS NULL OR valid_to > now())
     ORDER BY created_at`,
    [missionId, allowedSensitivity],
  );

  const procedures = await client.query<{
    id: string;
    statement: string;
    needs_review_reason: string | null;
  }>(
    `SELECT id, statement, needs_review_reason FROM claims
     WHERE mission_id = $1 AND claim_type = 'procedure' AND review_state = 'accepted'
       AND retracted_at IS NULL AND superseded_by IS NULL AND deleted_at IS NULL
       AND sensitivity = ANY($2::text[])
       AND (valid_from IS NULL OR valid_from <= now()) AND (valid_to IS NULL OR valid_to > now())
     ORDER BY created_at LIMIT 20`,
    [missionId, allowedSensitivity],
  );

  // A flagged constraint or procedure is still accepted (ADR 0012) but not settled. Unlike a
  // verified claim it cannot carry its flag in place — constraints are bare strings and an old
  // consumer would read a flagged procedure as a normal one — so flagged items are moved out of
  // the settled lists into `*_in_doubt`, mirroring the separate "Contested" heading verified
  // claims get in Markdown. Nothing is hidden; it is just not filed as an instruction.
  const inDoubt = (rows: { id: string; statement: string; needs_review_reason: string | null }[]) =>
    rows
      .filter((r) => r.needs_review_reason)
      .map((r) => ({
        id: r.id,
        statement: r.statement,
        needs_review_reason: r.needs_review_reason!,
      }));
  const settledOnly = <T extends { needs_review_reason: string | null }>(rows: T[]) =>
    rows.filter((r) => !r.needs_review_reason);

  for (const d of decisions.rows) {
    manifest.push({ objectType: 'decision', objectId: d.id, contentHash: null });
    items.push({ section: 'decisions', objectType: 'decision', objectId: d.id, contentHash: null });
  }
  for (const l of openLoops.rows) {
    manifest.push({ objectType: 'open_loop', objectId: l.id, contentHash: null });
    items.push({
      section: 'open_loops',
      objectType: 'open_loop',
      objectId: l.id,
      contentHash: null,
    });
  }
  for (const c of contradictions.rows) {
    manifest.push({ objectType: 'contradiction', objectId: c.id, contentHash: null });
    items.push({
      section: 'contradictions',
      objectType: 'contradiction',
      objectId: c.id,
      contentHash: null,
    });
  }
  for (const a of artifacts.rows) {
    manifest.push({ objectType: 'artifact', objectId: a.id, contentHash: null });
    items.push({ section: 'artifacts', objectType: 'artifact', objectId: a.id, contentHash: null });
  }

  const actions = actionsFor(consumerType);

  const ir: ContextIR = {
    objective: row.objective,
    definition_of_done: row.definition_of_done,
    constraints: settledOnly(constraints.rows).map((c) => c.statement),
    constraints_in_doubt: inDoubt(constraints.rows),
    current_state: {
      mission_id: row.id,
      title: row.title,
      state: row.state,
      updated_at: row.updated_at,
    },
    verified_claims: verified.rows.map((c) => toContextClaim(c, 'verified_claims')),
    uncertain_claims: uncertain.rows.map((c) => toContextClaim(c, 'uncertain_claims')),
    contradictions: contradictions.rows.map((c) => ({
      id: c.id,
      claim_a: { id: c.a_id, statement: c.a_statement },
      claim_b: { id: c.b_id, statement: c.b_statement },
      note: c.note,
    })),
    decisions: decisions.rows.map((d) => ({
      id: d.id,
      title: d.title,
      statement: d.statement,
      rationale: d.rationale,
      decided_at: d.decided_at,
      rejected_options: optionsByDecision.get(d.id) ?? [],
    })),
    open_loops: openLoops.rows,
    relevant_procedures: settledOnly(procedures.rows).map((p) => ({
      id: p.id,
      statement: p.statement,
    })),
    procedures_in_doubt: inDoubt(procedures.rows),
    artifacts: artifacts.rows,
    linked_note_claims: [],
    allowed_actions: actions.allowed,
    forbidden_actions: actions.forbidden,
    // Open questions are surfaced as questions, so the agent knows what is unresolved rather
    // than inventing an answer.
    questions: openLoops.rows.filter((l) => l.loop_type === 'question').map((l) => l.question),
    source_manifest: manifest.map((m) => ({
      object_type: m.objectType,
      object_id: m.objectId,
    })),
    revision: 0,
  };

  return {
    ir,
    manifest,
    items,
    linked: fromLinkedNotes.map((c) => ({
      claim: { ...asContextClaim(c), from_linked_notes: c.from_linked_notes },
      contentHash: c.content_hash,
    })),
  };
}

export async function compileContext(
  pool: Pool,
  ctx: CompilerContext,
  request: ContextRequest,
): Promise<ContextPack> {
  if (request.space_ids.length === 0) {
    throw scopeRequired('`space_ids` must list at least one space. There is no implicit scope.');
  }
  if (!request.mission_id) {
    // Mission-free packs (a whole space, a set of claims) are a later phase. Refusing is
    // better than returning something plausible but unspecified.
    throw badRequest('`mission_id` is required. Compiling a space-wide pack is not yet supported.');
  }

  const started = Date.now();
  const maxTokens = request.budgets?.max_tokens ?? 12_000;
  const format = request.format ?? 'json';
  const allowedSensitivity = request.allowed_sensitivity ?? ['public', 'internal'];

  return withTenantTransaction(
    pool,
    {
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      spaceIds: request.space_ids,
      ...(ctx.servicePrincipalId ? { servicePrincipalId: ctx.servicePrincipalId } : {}),
    },
    async (client) => {
      // The pack is filed under the spaces it was compiled from, and whoever cannot read every
      // one of them cannot read it (migration 0032). So the spaces recorded are the ones this
      // caller can reach, not the ones they typed: filing it under somebody else's would both
      // fail and tell them the space is there.
      const reachable = await client.query<{ id: string }>(
        `SELECT s.id FROM unnest($1::uuid[]) WITH ORDINALITY AS s(id, position)
          WHERE app_can_access_space(s.id, 'read') ORDER BY s.position`,
        [request.space_ids],
      );
      const spaceIds = reachable.rows.map((row) => row.id);
      if (spaceIds.length === 0) throw notFound();

      /**
       * The mission's revision is the journal position it was last touched at — the highest
       * event sequence carrying this mission_id, or touching a claim of a linked note.
       *
       * NOT `aggregate_versions.version`, which counts commands against the mission row
       * itself. Recording a decision, proposing a claim or answering an open loop bumps
       * *that* object's aggregate, leaving the mission's version untouched. Keying the cache
       * on it would serve a stale pack after every one of those, and deltas would never fire
       * because the revision never moved.
       *
       * Derived rather than maintained: every mission-related event already carries
       * `mission_id` (migration 0010), so there is no counter to keep in sync and no way for
       * the revision to drift from the history it describes.
       */
      const revision = await missionRevision(client, request.mission_id!);

      /**
       * The policy revision component of the cache key (§13.5).
       *
       * Derived from the caller's effective permissions, so a permission change produces a
       * different key and dependent packs stop being served — §13.5 requires exactly that,
       * and deriving it is more reliable than remembering to bump a counter.
       */
      const policyRow = await client.query<{ policy_revision: string }>(
        `SELECT md5(
                  coalesce(string_agg(sm.space_id::text || ':' || sm.role, ',' ORDER BY sm.space_id), '')
                  || coalesce((SELECT string_agg(g.id::text, ',' ORDER BY g.id) FROM grants g
                               WHERE g.subject_id = $1 AND g.revoked_at IS NULL), '')
                ) AS policy_revision
         FROM space_memberships sm WHERE sm.user_id = $1`,
        [ctx.userId ?? ctx.servicePrincipalId],
      );
      const policyRevision = policyRow.rows[0]?.policy_revision ?? 'none';

      const cacheKey = contextCacheKey({
        missionRevision: revision,
        consumerType: request.consumer.type,
        consumerModel: request.consumer.model ?? null,
        task: request.task ?? null,
        spaceIds,
        policyRevision,
        maxTokens,
        format,
        allowedSensitivity,
      });

      const loaded = await loadMissionContext(
        client,
        request.mission_id!,
        allowedSensitivity,
        request.consumer.type,
      );
      loaded.ir.revision = revision;

      // Budget by section, dropping strictly by priority (§13.3).
      const sections: BudgetSection[] = CONTEXT_SECTIONS.filter((name) => name !== LINKED).map(
        (name) => ({
          name,
          priority: SECTION_PRIORITY[name] ?? 99,
          tokens: estimateJsonTokens([
            (loaded.ir as unknown as Record<string, unknown>)[name],
            COMPANIONS[name]
              ? (loaded.ir as unknown as Record<string, unknown>)[COMPANIONS[name]]
              : null,
          ]),
          required: REQUIRED_SECTIONS.has(name),
        }),
      );
      /**
       * Budget against what is actually returned. Sections are sized as JSON, but a Markdown or
       * mobile pack is rendered text of a different length, so a pack that fit as JSON could
       * overflow once rendered. Plan, render, measure, and tighten the planning budget by the
       * overshoot until it fits or nothing droppable is left (required sections never drop).
       */
      let linkedKept = loaded.linked.length;
      const omittedFor = (dropped: readonly string[]): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const name of dropped) {
          const n = contestedCount(loaded.ir, name);
          if (n > 0) out[name] = n;
        }
        const n = loaded.linked.slice(linkedKept).filter((l) => l.claim.needs_review_reason).length;
        if (n > 0) out[LINKED] = n;
        return out;
      };
      const render = (candidate: ContextIR, dropped: readonly string[]): string | null =>
        format === 'markdown'
          ? renderMarkdown(candidate, dropped, omittedFor(dropped))
          : format === 'mobile'
            ? renderMobile(candidate)
            : null;
      const build = (planBudgetTokens: number) => {
        const plan = planBudget(sections, planBudgetTokens);
        const trimmed = { ...loaded.ir } as unknown as Record<string, unknown>;
        for (const dropped of plan.dropped) {
          // Emptied rather than deleted: a consumer reading `contradictions: []` alongside
          // `truncated_sections: ["contradictions"]` can tell "none" from "not shown".
          trimmed[dropped] = Array.isArray(trimmed[dropped]) ? [] : null;
          const companion = COMPANIONS[dropped];
          if (companion) trimmed[companion] = [];
        }
        const candidate = trimmed as unknown as ContextIR;
        const text = render(candidate, plan.dropped);
        const measured = text === null ? estimateJsonTokens(candidate) : estimateTokens(text);
        return { plan, ir: candidate, rendered: text, measured };
      };

      let planningBudget = maxTokens;
      let built = build(planningBudget);
      for (let pass = 0; pass < 8 && built.measured > maxTokens; pass++) {
        const tighter = planningBudget - (built.measured - maxTokens);
        if (tighter <= 0) break;
        const next = build(tighter);
        // Stop when tightening drops nothing more: what remains is required content.
        if (next.plan.dropped.length === built.plan.dropped.length) break;
        planningBudget = tighter;
        built = next;
      }

      /**
       * Then the claims of linked notes, into the room that is left (ADR 0027): as many as fit,
       * best first. A pack that already had to leave out something of the mission's own takes
       * none, so linking a note never costs the mission a section.
       */
      const withLinked = (count: number) => {
        linkedKept = count;
        const kept = loaded.linked.slice(0, count);
        const dropped =
          count < loaded.linked.length ? [...built.plan.dropped, LINKED] : built.plan.dropped;
        const candidate: ContextIR = {
          ...built.ir,
          linked_note_claims: kept.map((l) => l.claim),
          source_manifest: [
            ...built.ir.source_manifest,
            ...kept.map((l) => ({ object_type: 'claim', object_id: l.claim.id })),
          ],
        };
        const text = render(candidate, dropped);
        const measured = text === null ? estimateJsonTokens(candidate) : estimateTokens(text);
        return { ir: candidate, rendered: text, measured, dropped };
      };
      let fitted = withLinked(built.plan.dropped.length > 0 ? 0 : loaded.linked.length);
      if (fitted.measured > maxTokens && linkedKept > 0) {
        // Every claim adds to the size, so the largest count that fits is found by halving.
        let fits = 0;
        let tooMany = linkedKept;
        while (tooMany - fits > 1) {
          const middle = Math.floor((fits + tooMany) / 2);
          if (withLinked(middle).measured <= maxTokens) fits = middle;
          else tooMany = middle;
        }
        fitted = withLinked(fits);
        // Not even room to say in the text that there are some. `truncated_sections` still does.
        if (fitted.measured > maxTokens && built.measured <= maxTokens) {
          fitted = { ...built, dropped: fitted.dropped };
        }
      }
      const { ir, rendered, dropped } = fitted;
      const included = new Set(built.plan.included);
      const omitted = omittedFor(dropped);
      const overBudget = fitted.measured > maxTokens;

      /**
       * Delta (§13.3). Recompiling the previous revision would be expensive and, worse,
       * wrong: intervening corrections mean past state cannot be reconstructed from current
       * rows. So the previous compilation's stored content is the base — which is exactly
       * why §13.3 requires it to be recorded.
       */
      let isDelta = false;
      let changedSections: string[] | undefined;
      let baseRevision: number | null = null;

      if (request.known_revision !== undefined && request.known_revision < revision) {
        const previous = await client.query<{ content: Record<string, unknown>; revision: number }>(
          `SELECT content, revision FROM context_compilations
           WHERE mission_id = $1 AND revision <= $2 AND is_delta = false
           ORDER BY revision DESC, created_at DESC LIMIT 1`,
          [request.mission_id, request.known_revision],
        );
        const base = previous.rows[0];
        if (base) {
          isDelta = true;
          baseRevision = base.revision;
          changedSections = diffSections(
            // Packs from before linked notes had none.
            { [LINKED]: [], ...base.content },
            ir as unknown as Record<string, unknown>,
          ).filter((name) => (CONTEXT_SECTIONS as readonly string[]).includes(name));
        }
      }

      const digest = manifestHash([
        ...loaded.manifest,
        ...loaded.linked.map((l) => ({
          objectType: 'claim',
          objectId: l.claim.id,
          contentHash: l.contentHash,
        })),
      ]);
      const tokenEstimate = fitted.measured;

      // Record the request and the compilation. §13.3: "registra exactamente qué recibió el
      // consumidor" — reconstructing this later from current state is impossible once a
      // correction has landed.
      const requestRow = await client.query<{ id: string }>(
        `INSERT INTO context_requests (organization_id, space_id, mission_id,
                                       requested_space_ids, consumer_type, consumer_model,
                                       consumer_capabilities, task, known_revision, max_tokens,
                                       max_latency_ms, allowed_sensitivity, requested_sections,
                                       requested_by, requested_by_sp)
         VALUES ($1,$2,$3,$4::uuid[],$5,$6,$7::jsonb,$8,$9,$10,$11,$12::text[],$13::text[],$14,$15)
         RETURNING id`,
        [
          ctx.organizationId,
          spaceIds[0],
          request.mission_id,
          spaceIds,
          request.consumer.type,
          request.consumer.model ?? null,
          JSON.stringify(request.consumer.capabilities ?? []),
          request.task ?? null,
          request.known_revision ?? null,
          maxTokens,
          request.budgets?.max_latency_ms ?? null,
          allowedSensitivity,
          request.requested_sections ?? [],
          ctx.userId,
          ctx.servicePrincipalId ?? null,
        ],
      );

      const compileMs = Date.now() - started;
      const compilation = await client.query<{ id: string }>(
        `INSERT INTO context_compilations (request_id, organization_id, space_id, mission_id,
                                           revision, cache_key, manifest_hash, format, content,
                                           token_estimate, truncated_sections, compile_ms,
                                           is_delta, base_revision, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::text[],$12,$13,$14,
                 now() + interval '1 hour')
         RETURNING id`,
        [
          requestRow.rows[0]!.id,
          ctx.organizationId,
          spaceIds[0],
          request.mission_id,
          revision,
          cacheKey,
          digest,
          format,
          canonicalize(ir),
          tokenEstimate,
          dropped,
          compileMs,
          isDelta,
          baseRevision,
        ],
      );
      const compilationId = compilation.rows[0]!.id;

      const recorded = [
        ...loaded.items.map((item) => ({ ...item, included: included.has(item.section) })),
        ...loaded.linked.map((l, i) => ({
          section: LINKED,
          objectType: 'claim',
          objectId: l.claim.id,
          contentHash: l.contentHash,
          included: i < linkedKept,
        })),
      ];
      for (const [index, item] of recorded.entries()) {
        await client.query(
          `INSERT INTO context_items (compilation_id, organization_id, space_id, section,
                                      object_type, object_id, content_hash, ordinal, included,
                                      excluded_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            compilationId,
            ctx.organizationId,
            spaceIds[0],
            item.section,
            item.objectType,
            item.objectId,
            item.contentHash,
            index,
            item.included,
            item.included ? null : 'token_budget',
          ],
        );
      }

      return {
        compilation_id: compilationId,
        mission_id: request.mission_id!,
        revision,
        manifest_hash: digest,
        format,
        ...(rendered === null ? { context: ir } : { rendered }),
        token_estimate: tokenEstimate,
        truncated_sections: dropped,
        ...(Object.keys(omitted).length > 0 ? { omitted_contested: omitted } : {}),
        over_budget: overBudget,
        is_delta: isDelta,
        base_revision: baseRevision,
        ...(changedSections ? { changed_sections: changedSections } : {}),
        compile_ms: compileMs,
        cache_hit: false,
      };
    },
  );
}
