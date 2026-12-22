import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import {
  AcceptClaimBody,
  AddEntityNameBody,
  AddEntityNameResult,
  AnswerOpenLoopBody,
  AnswerOpenLoopResult,
  CorrectClaimBody,
  CreateMissionBody,
  CreateOpenLoopBody,
  DismissProposedAnswerBody,
  EntityBackfillResult,
  EntityList,
  EntityNameConflict,
  FlagContradictionBody,
  MergeEntityBody,
  MergeEntityResult,
  MissionMovePreview,
  MoveMissionBody,
  MoveMissionResult,
  MissionSnapshot,
  OpenLoopList,
  ProblemDetails,
  ContextPack,
  ContextRequest,
  ProposeClaimBody,
  RecordDecisionBody,
  RecordOutcomeBody,
  RenameEntityBody,
  RenameEntityResult,
  ResolveContradictionBody,
  RetractClaimBody,
  RetractionResult,
  ReviewQueueItem,
  SplitEntityBody,
  SplitEntityResult,
  TransitionMissionBody,
} from '@robbie-brain/contracts';
import { executeCommand } from '../modules/journal/application/command-bus.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import {
  answerOpenLoopHandler,
  createMissionHandler,
  createOpenLoopHandler,
  dismissProposedAnswerHandler,
  recordDecisionHandler,
  recordOutcomeHandler,
  transitionMissionHandler,
} from '../modules/missions/application/handlers.js';
import {
  moveMissionHandler,
  previewMissionMove,
} from '../modules/missions/application/move-mission.js';
import {
  getMissionSnapshot,
  getMissionTimeline,
  listMissions,
  listOpenLoops,
} from '../modules/missions/application/queries.js';
import {
  acceptClaimHandler,
  correctClaimHandler,
  flagContradictionHandler,
  proposeClaimHandler,
  resolveContradictionHandler,
  retractClaimHandler,
} from '../modules/cognition/application/handlers.js';
import {
  addEntityNameHandler,
  mergeEntityHandler,
  renameEntityHandler,
  splitEntityHandler,
} from '../modules/cognition/application/entity-handlers.js';
import {
  getBeliefGraph,
  getBeliefsAsOf,
  getClaimProvenance,
  listClaimsForReview,
  listEntities,
} from '../modules/cognition/application/queries.js';
import { compileContext } from '../modules/context/application/compiler.js';
import { enqueueEntityBackfill } from '../modules/models/application/entity-backfill.js';
import { badRequest, forbidden, notFound } from '../platform/problem.js';
import { isUser } from '../modules/identity/domain/principal.js';
import type { Principal } from '../modules/identity/domain/principal.js';

export interface RouteDeps {
  pool: Pool;
  broadcaster: Broadcaster;
}

interface Requestish {
  ctx: {
    principal: Principal | null;
    organizationId: string | null;
    requestId: string;
    traceId: string;
  };
}

/**
 * Resolves the acting principal. §26 requires two different agents to advance one mission, so a
 * service principal must be able to propose claims and record decisions — it simply cannot ACCEPT
 * them (§3.4). Which routes an agent reaches at all is decided before this (`AGENT_ROUTES`).
 */
export function actor(request: Requestish) {
  const principal = request.ctx.principal;
  const organizationId = request.ctx.organizationId;
  if (!principal) throw forbidden('This endpoint requires an authenticated principal.');
  if (!organizationId) throw badRequest('No organization resolved for this request.');

  return {
    organizationId,
    actor: isUser(principal)
      ? { type: 'user' as const, id: principal.userId, deviceId: principal.deviceId }
      : { type: 'service_principal' as const, id: principal.servicePrincipalId },
    userId: isUser(principal) ? principal.userId : null,
  };
}

/** For the reads an agent also makes (`AGENT_ROUTES`), as itself. */
function readContextOfAny(request: Requestish, spaceIds: readonly string[]) {
  const { organizationId, userId, actor: who } = actor(request);
  return {
    userId,
    organizationId,
    spaceIds,
    ...(userId === null ? { servicePrincipalId: who.id } : {}),
  };
}

/** Every other read requires a person. */
export function readContext(request: Requestish, spaceIds: readonly string[]) {
  const principal = request.ctx.principal;
  const organizationId = request.ctx.organizationId;
  if (!principal || !isUser(principal)) throw forbidden('This endpoint requires a user session.');
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { userId: principal.userId, organizationId, spaceIds };
}

export const spaceIdsFrom = (raw: string | undefined): string[] => {
  const ids = (raw ?? '').split(',').filter(Boolean);
  if (ids.length === 0) {
    // §3.6 — refuse, never narrow.
    throw badRequest('`space_ids` must name at least one space. There is no implicit scope.');
  }
  return ids;
};

export async function registerMissionRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const { pool, broadcaster } = deps;

  /** Publishes after commit (§10.2 step 12) — never inside the transaction. */
  const publish = (
    organizationId: string,
    published: readonly {
      sequence: string;
      eventType: string;
      spaceId: string;
      payload: unknown;
    }[],
  ) => {
    for (const change of published) {
      broadcaster.publish(organizationId, {
        sequence: change.sequence,
        eventType: change.eventType,
        spaceId: change.spaceId,
        payload: change.payload,
      });
    }
  };

  // -------------------------------------------------------------------------
  // Missions
  // -------------------------------------------------------------------------

  app.post(
    '/v1/missions',
    {
      schema: {
        operationId: 'createMission',
        description: 'Create a mission — the unit of continuity (spec §9.5).',
        body: CreateMissionBody,
        response: { 200: Type.Unknown(), 201: Type.Unknown(), 400: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof CreateMissionBody.static;

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'mission.create',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: {
            title: body.title,
            objective: body.objective,
            ...(body.definition_of_done !== undefined
              ? { definitionOfDone: body.definition_of_done }
              : {}),
            ...(body.intent_id !== undefined ? { intentId: body.intent_id } : {}),
            ...(body.priority !== undefined ? { priority: body.priority } : {}),
            ...(body.due_at !== undefined ? { dueAt: body.due_at } : {}),
            ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        createMissionHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return {
        mission_id: output.result.missionId,
        command_id: output.commandId,
        status: output.status,
        state: output.result.state,
        revision: output.aggregateVersion,
        // The version to send as `expected_version` in the next command on this mission.
        version: output.aggregateVersion,
        created_at: output.result.createdAt,
      };
    },
  );

  app.post(
    '/v1/missions/:id/transitions',
    {
      schema: {
        operationId: 'transitionMission',
        description:
          'Move a mission between lifecycle states. Some transitions need a reason. Moving a ' +
          'mission into or out of done or abandoned is a person’s decision: an agent gets 403 ' +
          'and should move the mission to review instead (ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: TransitionMissionBody,
        response: {
          200: Type.Unknown(),
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof TransitionMissionBody.static;
      const { id } = request.params as { id: string };

      const spaceId = await resolveObjectSpace(pool, organizationId, 'mission', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'mission.transition',
          organizationId,
          spaceId,
          actor: who,
          payload: {
            missionId: id,
            toState: body.to_state,
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
          },
          ...(body.expected_version !== undefined
            ? { expectedVersion: body.expected_version }
            : {}),
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        transitionMissionHandler,
      );

      publish(organizationId, output.published);
      return {
        mission_id: id,
        from: output.result.from,
        to: output.result.to,
        revision: output.aggregateVersion,
        status: output.status,
      };
    },
  );

  app.get(
    '/v1/missions/:id/move',
    {
      schema: {
        operationId: 'previewMissionMove',
        description:
          'What moving a mission to the space `to` would do. Without `to`, only whether the ' +
          'caller may move it (ADR 0032).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({ to: Type.Optional(Type.String({ format: 'uuid' })) }),
        response: {
          200: MissionMovePreview,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const { to } = request.query as { to?: string };
      const { userId, organizationId } = readContext(request, []);
      const spaceId = await resolveObjectSpace(pool, organizationId, 'mission', id, request);
      return previewMissionMove(pool, { userId, organizationId, spaceIds: [spaceId] }, id, to);
    },
  );

  app.post(
    '/v1/missions/:id/move',
    {
      schema: {
        operationId: 'moveMission',
        description:
          'Move a mission to another space, of this organization or another of the caller’s. ' +
          'Its questions, decisions and outcomes go with it; notes, claims and entities stay ' +
          'and are unlinked (ADR 0032). For its creator or an owner of its space, who can ' +
          'write in the target. Agents may not. Never queued offline.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: MoveMissionBody,
        response: {
          200: MoveMissionResult,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who, userId } = actor(request);
      if (userId === null) throw forbidden('Only a person can move a mission.');
      const { id } = request.params as { id: string };
      const body = request.body as MoveMissionBody;
      const spaceId = await resolveObjectSpace(pool, organizationId, 'mission', id, request);

      const output = await executeCommand(
        pool,
        {
          // A second attempt is refused by the version, so a retry needs no id of its own.
          clientCommandId: randomUUID(),
          commandType: 'mission.move',
          organizationId,
          spaceId,
          alsoSpaceId: body.to_space_id,
          erases: true,
          actor: who,
          payload: {
            missionId: id,
            toSpaceId: body.to_space_id,
            expectedVersion: body.expected_version,
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        moveMissionHandler,
      );

      const moved = output.result;
      for (const [organization, sequence, eventType, space] of [
        [organizationId, moved.awaySequence, 'mission.moved_away', moved.fromSpaceId],
        [moved.toOrganizationId, moved.arrivedSequence, 'mission.arrived', body.to_space_id],
      ] as const) {
        broadcaster.publish(organization, {
          sequence,
          eventType,
          spaceId: space,
          payload: { mission_id: id },
        });
      }
      return {
        mission_id: id,
        space_id: body.to_space_id,
        version: moved.version,
        notes_unlinked: moved.notes,
        claims_unlinked: moved.claims,
      };
    },
  );

  app.get(
    '/v1/missions',
    {
      schema: {
        operationId: 'listMissions',
        description: 'Missions in the named spaces.',
        querystring: Type.Object({
          space_ids: Type.String({ description: 'Comma-separated space ids. Required.' }),
          states: Type.Optional(Type.String({ description: 'Comma-separated states.' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
        response: { 400: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string; states?: string; limit?: number };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      const states = query.states?.split(',').filter(Boolean);
      return listMissions(pool, ctx, {
        ...(states && states.length > 0 ? { states } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    },
  );

  app.get(
    '/v1/missions/:id',
    {
      schema: {
        operationId: 'getMissionSnapshot',
        description:
          'Everything needed to resume a mission: state, beliefs, doubts, open loops, ' +
          'decisions, artifacts, linked notes with their claims, and notes that may belong too ' +
          '(spec §26 — resumption time; ADR 0027).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({ space_ids: Type.String() }),
        response: { 200: MissionSnapshot, 400: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      const { id } = request.params as { id: string };
      return getMissionSnapshot(pool, ctx, id);
    },
  );

  app.get(
    '/v1/missions/:id/timeline',
    {
      schema: {
        operationId: 'getMissionTimeline',
        description: 'The mission timeline, read from the journal (spec §9.5 F08).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({
          space_ids: Type.String(),
          after_sequence: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
        response: { 400: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as {
        space_ids: string;
        after_sequence?: string;
        limit?: number;
      };
      const ctx = readContextOfAny(request, spaceIdsFrom(query.space_ids));
      const { id } = request.params as { id: string };
      return getMissionTimeline(pool, ctx, id, {
        ...(query.after_sequence !== undefined ? { afterSequence: query.after_sequence } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    },
  );

  // -------------------------------------------------------------------------
  // Decisions, open loops, outcomes
  // -------------------------------------------------------------------------

  app.post(
    '/v1/decisions',
    {
      schema: {
        operationId: 'recordDecision',
        description:
          'Record a decision and the options that lost (spec §9.5). A decision recorded by a ' +
          'service principal is stored as proposed and is not listed as settled in a context ' +
          'pack; only a person records a decided one (ADR 0023).',
        body: RecordDecisionBody,
        response: { 200: Type.Unknown(), 201: Type.Unknown(), 400: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof RecordDecisionBody.static;

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'decision.record',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: {
            title: body.title,
            statement: body.statement,
            ...(body.rationale !== undefined ? { rationale: body.rationale } : {}),
            ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
            ...(body.supersedes_decision_id !== undefined
              ? { supersedesDecisionId: body.supersedes_decision_id }
              : {}),
            ...(body.options
              ? {
                  options: body.options.map((option) => ({
                    label: option.label,
                    ...(option.description !== undefined
                      ? { description: option.description }
                      : {}),
                    ...(option.chosen !== undefined ? { chosen: option.chosen } : {}),
                    ...(option.rejected_because !== undefined
                      ? { rejectedBecause: option.rejected_because }
                      : {}),
                  })),
                }
              : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        recordDecisionHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return {
        decision_id: output.result.decisionId,
        command_id: output.commandId,
        status: output.status,
        decided_at: output.result.decidedAt,
      };
    },
  );

  app.get(
    '/v1/open-loops',
    {
      schema: {
        operationId: 'listOpenLoops',
        description:
          'Open questions in the named spaces, with or without a mission, newest first. An ' +
          'agent’s suggested answer appears as `proposal` (is_proposal: true), never as ' +
          '`answer`: only a person’s answer settles a loop (ADR 0023). Same visibility as ' +
          'GET /v1/missions.',
        querystring: Type.Object({
          space_ids: Type.String({ description: 'Comma-separated space ids. Required.' }),
          status: Type.Optional(
            Type.Union([Type.Literal('open'), Type.Literal('answered'), Type.Literal('dropped')]),
          ),
          mission_id: Type.Optional(Type.String({ format: 'uuid' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          cursor: Type.Optional(Type.String()),
        }),
        response: { 200: OpenLoopList, 400: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as {
        space_ids: string;
        status?: 'open' | 'answered' | 'dropped';
        mission_id?: string;
        limit?: number;
        cursor?: string;
      };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      return listOpenLoops(pool, ctx, {
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.mission_id !== undefined ? { missionId: query.mission_id } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      });
    },
  );

  app.post(
    '/v1/open-loops',
    {
      schema: {
        operationId: 'createOpenLoop',
        description: 'Record an unresolved question or dependency (spec §9.5).',
        body: CreateOpenLoopBody,
        response: { 200: Type.Unknown(), 201: Type.Unknown(), 400: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof CreateOpenLoopBody.static;

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'open_loop.create',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: {
            question: body.question,
            ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
            ...(body.loop_type !== undefined ? { loopType: body.loop_type } : {}),
            ...(body.blocked_on !== undefined ? { blockedOn: body.blocked_on } : {}),
            ...(body.due_at !== undefined ? { dueAt: body.due_at } : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        createOpenLoopHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return { open_loop_id: output.result.openLoopId, status: output.status };
    },
  );

  app.post(
    '/v1/open-loops/:id/answer',
    {
      schema: {
        operationId: 'answerOpenLoop',
        description:
          'Answer an open loop. A person’s answer closes it (answer_state "answered"). An ' +
          'agent’s answer is stored as a proposal and the loop stays open (answer_state ' +
          '"proposed"); a person confirms it by answering, or discards it. Only one proposal ' +
          'is pending per loop: another agent gets 409 (ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: AnswerOpenLoopBody,
        response: {
          200: AnswerOpenLoopResult,
          400: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof AnswerOpenLoopBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'open_loop', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'open_loop.answer',
          organizationId,
          spaceId,
          actor: who,
          payload: { openLoopId: id, answer: body.answer },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        answerOpenLoopHandler,
      );

      publish(organizationId, output.published);
      return {
        open_loop_id: id,
        status: output.status,
        // A replayed command from before 0030 has no answerState; every answer closed its loop then.
        answer_state: output.result.answerState ?? 'answered',
      };
    },
  );

  app.post(
    '/v1/open-loops/:id/proposed-answer/dismiss',
    {
      schema: {
        operationId: 'dismissProposedAnswer',
        description:
          'Discard the answer an agent proposed for an open loop. The loop stays open. Only a ' +
          'person may do this; an agent gets 403 (ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: DismissProposedAnswerBody,
        response: {
          200: Type.Unknown(),
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof DismissProposedAnswerBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'open_loop', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'open_loop.dismiss_answer',
          organizationId,
          spaceId,
          actor: who,
          payload: { openLoopId: id },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        dismissProposedAnswerHandler,
      );

      publish(organizationId, output.published);
      return { open_loop_id: id, status: output.status };
    },
  );

  app.post(
    '/v1/outcomes',
    {
      schema: {
        operationId: 'recordOutcome',
        description: 'Record a verifiable result (spec §1 — learning evaluated by outcomes).',
        body: RecordOutcomeBody,
        response: { 200: Type.Unknown(), 201: Type.Unknown(), 400: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof RecordOutcomeBody.static;

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'outcome.record',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: {
            statement: body.statement,
            result: body.result,
            ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
            ...(body.decision_id !== undefined ? { decisionId: body.decision_id } : {}),
            ...(body.verified_by !== undefined ? { verifiedBy: body.verified_by } : {}),
            ...(body.verification_note !== undefined
              ? { verificationNote: body.verification_note }
              : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        recordOutcomeHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return { outcome_id: output.result.outcomeId, status: output.status };
    },
  );

  // -------------------------------------------------------------------------
  // Claims
  // -------------------------------------------------------------------------

  app.post(
    '/v1/claims/proposals',
    {
      schema: {
        operationId: 'proposeClaim',
        description:
          'Propose a claim. Always lands in `proposed` — models propose, people accept (§3.4).',
        body: ProposeClaimBody,
        response: { 200: Type.Unknown(), 201: Type.Unknown(), 400: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof ProposeClaimBody.static;
      // The job a claim says it came from is what lets a new reading of the note replace it (ADR
      // 0028). The extractor's own do not come through here.
      if (body.job_id !== undefined && who.type !== 'user') {
        throw badRequest('An agent’s proposal does not come from a job. Leave `job_id` out.');
      }

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'claim.propose',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: {
            statement: body.statement,
            ...(body.claim_type !== undefined ? { claimType: body.claim_type } : {}),
            ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
            ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
            ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
            ...(body.model_id !== undefined ? { modelId: body.model_id } : {}),
            ...(body.prompt_version !== undefined ? { promptVersion: body.prompt_version } : {}),
            ...(body.job_id !== undefined ? { jobId: body.job_id } : {}),
            ...(body.depends_on !== undefined ? { dependsOn: body.depends_on } : {}),
            ...(body.support
              ? {
                  support: body.support.map((s) => ({
                    ...(s.evidence_id !== undefined ? { evidenceId: s.evidence_id } : {}),
                    ...(s.segment_id !== undefined ? { segmentId: s.segment_id } : {}),
                    ...(s.excerpt !== undefined ? { excerpt: s.excerpt } : {}),
                    ...(s.support_type !== undefined ? { supportType: s.support_type } : {}),
                  })),
                }
              : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        proposeClaimHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return {
        claim_id: output.result.claimId,
        command_id: output.commandId,
        status: output.status,
        review_state: output.result.reviewState,
        support_count: output.result.supportCount,
      };
    },
  );

  app.post(
    '/v1/claims/:id/accept',
    {
      schema: {
        operationId: 'acceptClaim',
        description:
          'Accept a proposed claim. Only a person may accept (spec §3.4): a service principal ' +
          'gets 403 however much evidence its claim carries. The claim also needs supporting ' +
          'evidence, or an explicit user assertion (spec §11.3). Accepting a claim that is ' +
          'already accepted but flagged for review (a premise beneath it moved, ADR 0012) ' +
          'clears the flag: the person has re-read it and it still holds. When the note behind ' +
          'the claim was corrected after the claim was made (`version_required`), ' +
          '`expected_version` is required and a missing or old one gets 409, whatever a later reading says (ADR 0028). ' +
          'Accepting a proposal with `correction_of` replaces that claim only when ' +
          '`replaces_claim_id` names it.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: AcceptClaimBody,
        response: {
          200: Type.Unknown(),
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof AcceptClaimBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'claim', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'claim.accept',
          organizationId,
          spaceId,
          actor: who,
          payload: {
            claimId: id,
            ...(body.user_assertion !== undefined ? { userAssertion: body.user_assertion } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.replaces_claim_id !== undefined
              ? { replacesClaimId: body.replaces_claim_id }
              : {}),
          },
          ...(body.expected_version !== undefined
            ? { expectedVersion: body.expected_version }
            : {}),
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        acceptClaimHandler,
      );

      publish(organizationId, output.published);
      return {
        claim_id: id,
        review_state: output.result.reviewState,
        status: output.status,
        version: output.aggregateVersion,
        ...(output.result.supersededClaimId
          ? { superseded_claim_id: output.result.supersededClaimId }
          : {}),
      };
    },
  );

  app.post(
    '/v1/claims/:id/correct',
    {
      schema: {
        operationId: 'correctClaim',
        description:
          'Supersede a claim with a corrected statement. The original is kept and marked; ' +
          'dependents are flagged for review, never auto-retracted (ADR 0012). A service ' +
          'principal may correct only unaccepted claims it proposed itself (403 otherwise; ' +
          'ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: CorrectClaimBody,
        response: {
          200: RetractionResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof CorrectClaimBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'claim', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'claim.correct',
          organizationId,
          spaceId,
          actor: who,
          payload: {
            claimId: id,
            statement: body.statement,
            reason: body.reason,
            ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
            ...(body.support
              ? {
                  support: body.support.map((s) => ({
                    ...(s.evidence_id !== undefined ? { evidenceId: s.evidence_id } : {}),
                    ...(s.segment_id !== undefined ? { segmentId: s.segment_id } : {}),
                    ...(s.excerpt !== undefined ? { excerpt: s.excerpt } : {}),
                  })),
                }
              : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        correctClaimHandler,
      );

      publish(organizationId, output.published);
      return {
        claim_id: id,
        superseded_by: output.result.supersededBy,
        flagged_dependents: output.result.flaggedDependents,
        truncated: output.result.truncated,
        spared_grounded: output.result.sparedGrounded ?? [],
        spared_settled: output.result.sparedSettled ?? [],
      };
    },
  );

  app.post(
    '/v1/claims/:id/retract',
    {
      schema: {
        operationId: 'retractClaim',
        description:
          'Withdraw a claim. The row is kept and marked retracted; dependents are flagged ' +
          'for review, never auto-retracted (ADR 0012). A service principal may withdraw only ' +
          'unaccepted claims it proposed itself (403 otherwise; ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: RetractClaimBody,
        response: {
          200: RetractionResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof RetractClaimBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'claim', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'claim.retract',
          organizationId,
          spaceId,
          actor: who,
          payload: { claimId: id, reason: body.reason },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        retractClaimHandler,
      );

      publish(organizationId, output.published);
      return {
        claim_id: id,
        superseded_by: null,
        flagged_dependents: output.result.flaggedDependents,
        truncated: output.result.truncated,
        spared_grounded: output.result.sparedGrounded ?? [],
        spared_settled: output.result.sparedSettled ?? [],
      };
    },
  );

  app.get(
    '/v1/claims/review-queue',
    {
      schema: {
        operationId: 'listClaimsForReview',
        description:
          'Claims awaiting a decision, plus claims a retraction upstream or a corrected source ' +
          'has cast doubt on. `source_corrected`, `replaces` and `correction_of` say what a ' +
          'correction of the note did to each (ADR 0028); `version` is what accepting one names.',
        querystring: Type.Object({
          space_ids: Type.String(),
          mission_id: Type.Optional(Type.String({ format: 'uuid' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
        response: {
          200: Type.Object({ items: Type.Array(ReviewQueueItem), next_cursor: Type.Null() }),
          400: ProblemDetails,
        },
      },
    },
    async (request) => {
      const query = request.query as {
        space_ids: string;
        mission_id?: string;
        limit?: number;
      };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      return listClaimsForReview(pool, ctx, {
        ...(query.mission_id !== undefined ? { missionId: query.mission_id } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    },
  );

  app.get(
    '/v1/claims/as-of',
    {
      schema: {
        operationId: 'getBeliefsAsOf',
        description:
          'What was believed, on two clocks: `known_at` replays acceptance, correction and ' +
          "retraction as they had happened by then; `valid_at` checks each claim's own " +
          'validity window. Both default to now.',
        querystring: Type.Object({
          space_ids: Type.String(),
          mission_id: Type.Optional(Type.String({ format: 'uuid' })),
          known_at: Type.Optional(Type.String({ format: 'date-time' })),
          valid_at: Type.Optional(Type.String({ format: 'date-time' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
          // Which end of the list a `limit` keeps. `oldest` (the default) replays history in
          // order; `newest` is what a person browsing their beliefs wants, so that past the
          // limit it is the old claims that are cut, not the ones just accepted.
          order: Type.Optional(Type.Union([Type.Literal('oldest'), Type.Literal('newest')])),
        }),
        response: { 400: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as {
        space_ids: string;
        mission_id?: string;
        known_at?: string;
        valid_at?: string;
        limit?: number;
        order?: 'oldest' | 'newest';
      };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      return getBeliefsAsOf(pool, ctx, {
        ...(query.order !== undefined ? { order: query.order } : {}),
        ...(query.mission_id !== undefined ? { missionId: query.mission_id } : {}),
        ...(query.known_at !== undefined ? { knownAt: query.known_at } : {}),
        ...(query.valid_at !== undefined ? { validAt: query.valid_at } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    },
  );

  app.get(
    '/v1/graph',
    {
      schema: {
        operationId: 'getBeliefGraph',
        description:
          'What is believed now, as a graph: accepted claims, the evidence supporting them, ' +
          'their missions, and dependency and contradiction edges between them. Past `limit` ' +
          'claims the newest are kept and `truncated` is true. Edges join only nodes returned. ' +
          'With `entities=true`, also the people, organisations, projects and places the ' +
          'claims name (`entity` nodes, `mentions` edges); off by default, so a client that ' +
          'predates them never receives a kind it does not know. Claim nodes carry their ' +
          '`review_state`, `needs_review` (with its reason) and `contested` (an open ' +
          'contradiction joins it to another claim in the graph). `include=proposed` also ' +
          'returns claims still awaiting review (`proposed`, `tentative`), within the same ' +
          'spaces; off by default. A note linked to a mission has an `in_mission` edge to it ' +
          '(`detail: linked_note`), and with `entities=true` a mission has a `mentions` edge to ' +
          'each entity a person tied it to (`detail: mission_subject`), when both are in the graph.',
        querystring: Type.Object({
          space_ids: Type.String(),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
          entities: Type.Optional(Type.Boolean()),
          include: Type.Optional(Type.Union([Type.Literal('proposed')])),
        }),
        response: { 400: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as {
        space_ids: string;
        limit?: number;
        entities?: boolean;
        include?: 'proposed';
      };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      return getBeliefGraph(pool, ctx, {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        entities: query.entities === true,
        includeProposed: query.include === 'proposed',
      });
    },
  );

  app.post(
    '/v1/entities/backfill',
    {
      schema: {
        operationId: 'backfillEntities',
        description:
          'Queue entity extraction for claims made before entities existed (ADR 0025): live ' +
          'claims in these spaces with a cited segment and no entity yet. Creates no claim; a ' +
          'worker lists the names in the statements and the server links those the sources ' +
          'contain. Safe to repeat: a claim already waiting is not queued twice.',
        body: Type.Object({
          space_ids: Type.Array(Type.String({ format: 'uuid' }), { minItems: 1 }),
        }),
        response: {
          202: EntityBackfillResult,
          400: ProblemDetails,
          403: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as { space_ids: string[] };
      const ctx = readContext(request, body.space_ids);
      const queued = await enqueueEntityBackfill(pool, ctx);
      return reply.code(202).send(queued);
    },
  );

  // -------------------------------------------------------------------------
  // Entities: merging, splitting, renaming and other names (ADR 0025, migration 0029)
  // -------------------------------------------------------------------------

  /**
   * Who may change entities, and where.
   *
   * People only: an entity is somebody's name, and deciding two names are one thing is a
   * person's call (a worker is refused, as on the backfill route). Write access to the named
   * space is checked up front, as the offline outbox does, so a read-only member, a space in
   * another tenant and a space that does not exist all get the same 404 rather than a raw
   * policy error.
   */
  const entityEditor = async (request: Requestish, spaceId: string) => {
    const principal = request.ctx.principal;
    const organizationId = request.ctx.organizationId;
    if (!principal || !isUser(principal)) {
      throw forbidden('Changing entities requires a user session.');
    }
    if (!organizationId) throw badRequest('No organization resolved for this request.');
    const writable = await withSystemTransaction(pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT s.id FROM list_user_spaces($1, $2) s
          WHERE s.id = $3::uuid AND has_space_permission($1, s.id, 'write')`,
        [principal.userId, organizationId, spaceId],
      );
      return rows.length > 0;
    });
    if (!writable) throw notFound();
    return {
      organizationId,
      actor: { type: 'user' as const, id: principal.userId, deviceId: principal.deviceId },
    };
  };

  app.get(
    '/v1/entities',
    {
      schema: {
        operationId: 'listEntities',
        description:
          'The people, organisations, projects and places in these spaces (ADR 0025): roots ' +
          'only, each with the other names that resolve to it and how many distinct live ' +
          'claims name it or any of them. Busiest first, then by name. Past `limit` the rest ' +
          'are cut and `truncated` is true. `similar` points out names that look like one name ' +
          'spelled twice; only a person merges them.',
        querystring: Type.Object({
          space_ids: Type.String(),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
        response: { 200: EntityList, 400: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string; limit?: number };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      return listEntities(pool, ctx, {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
    },
  );

  app.post(
    '/v1/entities/:id/merge',
    {
      schema: {
        operationId: 'mergeEntity',
        description:
          'Make this entity another name for `target_id`. Both must be live roots in the ' +
          'named space (409 if either is already another name). No claim link is rewritten, ' +
          'so `split` undoes it exactly. People only.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: MergeEntityBody,
        response: {
          200: MergeEntityResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const body = request.body as typeof MergeEntityBody.static;
      const { id } = request.params as { id: string };
      const { organizationId, actor: who } = await entityEditor(request, body.space_id);
      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'entity.merge',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: { sourceId: id, targetId: body.target_id },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        mergeEntityHandler,
      );
      publish(organizationId, output.published);
      return { source_id: output.result.sourceId, target_id: output.result.targetId };
    },
  );

  app.post(
    '/v1/entities/:id/split',
    {
      schema: {
        operationId: 'splitEntity',
        description:
          'Stop this entity being another name for what it points to. Undoes a merge, or ' +
          'removes another name; claim links were never moved, so nothing else changes. ' +
          '409 when it is not another name. People only.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: SplitEntityBody,
        response: {
          200: SplitEntityResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const body = request.body as typeof SplitEntityBody.static;
      const { id } = request.params as { id: string };
      const { organizationId, actor: who } = await entityEditor(request, body.space_id);
      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'entity.split',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: { entityId: id },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        splitEntityHandler,
      );
      publish(organizationId, output.published);
      return { entity_id: output.result.entityId, former_root_id: output.result.formerRootId };
    },
  );

  app.post(
    '/v1/entities/:id/names',
    {
      schema: {
        operationId: 'addEntityName',
        description:
          'Add another name to a root entity. A name nobody uses becomes a new row pointing ' +
          'at it; one that already resolves to it is a no-op success; one that belongs to a ' +
          'different entity is a 409 carrying that entity (`entity_id`, `entity_name`) so a ' +
          'client can offer the merge. People only.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: AddEntityNameBody,
        response: {
          200: AddEntityNameResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: EntityNameConflict,
        },
      },
    },
    async (request) => {
      const body = request.body as typeof AddEntityNameBody.static;
      const { id } = request.params as { id: string };
      const { organizationId, actor: who } = await entityEditor(request, body.space_id);
      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'entity.add_name',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: { entityId: id, name: body.name },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        addEntityNameHandler,
      );
      publish(organizationId, output.published);
      return {
        entity_id: output.result.entityId,
        name_id: output.result.nameId,
        created: output.result.created,
      };
    },
  );

  app.post(
    '/v1/entities/:id/rename',
    {
      schema: {
        operationId: 'renameEntity',
        description:
          'Change what a root entity is called. Claims that used the old name still land on ' +
          'it; the new name is registered like `names` does, with the same 409 when it ' +
          'belongs to a different entity. Renaming back to an earlier name works. People only.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: RenameEntityBody,
        response: {
          200: RenameEntityResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
          409: EntityNameConflict,
        },
      },
    },
    async (request) => {
      const body = request.body as typeof RenameEntityBody.static;
      const { id } = request.params as { id: string };
      const { organizationId, actor: who } = await entityEditor(request, body.space_id);
      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'entity.rename',
          organizationId,
          spaceId: body.space_id,
          actor: who,
          payload: { entityId: id, name: body.name },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        renameEntityHandler,
      );
      publish(organizationId, output.published);
      return {
        entity_id: output.result.entityId,
        name: output.result.name,
        name_id: output.result.nameId,
      };
    },
  );

  app.get(
    '/v1/claims/:id/provenance',
    {
      schema: {
        operationId: 'getClaimProvenance',
        description:
          'Where a claim came from and what leans on it — including what a retraction ' +
          'would flag (spec §20.2).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({ space_ids: Type.String() }),
        response: { 400: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string };
      const ctx = readContextOfAny(request, spaceIdsFrom(query.space_ids));
      const { id } = request.params as { id: string };
      return getClaimProvenance(pool, ctx, id);
    },
  );

  // -------------------------------------------------------------------------
  // Context
  // -------------------------------------------------------------------------

  app.post(
    '/v1/context/compile',
    {
      schema: {
        operationId: 'compileContext',
        description:
          'Compile a mission into a context pack for a specific consumer and token budget ' +
          '(spec §13). Pass `known_revision` to learn which sections changed; the full pack is ' +
          'still returned.',
        body: ContextRequest,
        response: { 200: ContextPack, 400: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const principal = request.ctx.principal;
      const organizationId = request.ctx.organizationId;
      if (!principal) throw forbidden('This endpoint requires an authenticated principal.');
      if (!organizationId) throw badRequest('No organization resolved for this request.');
      const body = request.body as typeof ContextRequest.static;

      // Agents compile context for themselves — that is the point of §26's handoff — so a
      // service principal is a first-class caller here.
      return compileContext(
        pool,
        isUser(principal)
          ? { userId: principal.userId, organizationId }
          : {
              userId: null,
              organizationId,
              servicePrincipalId: principal.servicePrincipalId,
            },
        body,
      );
    },
  );

  app.get(
    '/v1/context/:id',
    {
      schema: {
        operationId: 'getContextCompilation',
        description:
          'Retrieve a previous compilation exactly as the consumer received it (spec §13.3).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({ space_ids: Type.String() }),
        response: { 400: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string };
      const ctx = readContext(request, spaceIdsFrom(query.space_ids));
      const { id } = request.params as { id: string };
      const { withTenantTransaction } = await import('@robbie-brain/db');

      return withTenantTransaction(pool, ctx, async (client) => {
        const { rows } = await client.query(
          `SELECT id AS compilation_id, mission_id, revision, manifest_hash, format, content,
                  token_estimate, truncated_sections, is_delta, base_revision, compile_ms,
                  created_at
           FROM context_compilations WHERE id = $1`,
          [id],
        );
        if (!rows[0]) throw notFound();
        return rows[0];
      });
    },
  );

  // -------------------------------------------------------------------------
  // Contradictions
  // -------------------------------------------------------------------------

  app.post(
    '/v1/contradictions',
    {
      schema: {
        operationId: 'flagContradiction',
        description:
          'Record that two claims cannot both hold. Deliberately does not resolve it — ' +
          'choosing which survives is a human judgement (§3.4).',
        body: FlagContradictionBody,
        response: {
          200: Type.Unknown(),
          201: Type.Unknown(),
          400: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof FlagContradictionBody.static;
      const spaceId = await resolveObjectSpace(
        pool,
        organizationId,
        'claim',
        body.claim_a_id,
        request,
      );

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'contradiction.flag',
          organizationId,
          spaceId,
          actor: who,
          payload: {
            claimAId: body.claim_a_id,
            claimBId: body.claim_b_id,
            ...(body.note !== undefined ? { note: body.note } : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        flagContradictionHandler,
      );

      publish(organizationId, output.published);
      void reply.code(output.status === 'replayed' ? 200 : 201);
      return {
        contradiction_id: output.result.contradictionId,
        status: output.result.status,
        command_status: output.status,
      };
    },
  );

  app.post(
    '/v1/contradictions/:id/resolve',
    {
      schema: {
        operationId: 'resolveContradiction',
        description:
          'Record how a contradiction was settled. Does not retract the losing claim — ' +
          'that is a separate command with its own reason and cascade. Only a person may ' +
          'resolve (403 for a service principal, which may flag; ADR 0023).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: ResolveContradictionBody,
        response: {
          200: Type.Unknown(),
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { organizationId, actor: who } = actor(request);
      const body = request.body as typeof ResolveContradictionBody.static;
      const { id } = request.params as { id: string };
      const spaceId = await resolveObjectSpace(pool, organizationId, 'contradiction', id, request);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'contradiction.resolve',
          organizationId,
          spaceId,
          actor: who,
          payload: {
            contradictionId: id,
            resolution: body.resolution,
            ...(body.resolved_claim_id !== undefined
              ? { resolvedClaimId: body.resolved_claim_id }
              : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        resolveContradictionHandler,
      );

      publish(organizationId, output.published);
      return { contradiction_id: id, status: output.result.status };
    },
  );
}

/**
 * A command addressed by id needs the object's space before a scoped transaction can be
 * opened. That lookup cannot happen inside a tenant transaction (the space is what it is
 * looking for) and cannot happen in a context-less one either — FORCE RLS denies by default,
 * which is what made every id-addressed command return 404 before migration 0012.
 *
 * `resolve_object_space` is the narrow SECURITY DEFINER resolver for exactly this question,
 * constrained to spaces the caller can already reach. An object in another tenant produces no
 * row, which the caller sees as the same 404 as an id that never existed (§8.4).
 */
export async function resolveObjectSpace(
  pool: Pool,
  organizationId: string,
  objectType: 'mission' | 'claim' | 'open_loop' | 'contradiction' | 'decision' | 'evidence',
  id: string,
  request: Requestish,
): Promise<string> {
  const principal = request.ctx.principal;
  const userId = principal && isUser(principal) ? principal.userId : null;

  return withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ space_id: string }>(
      'SELECT space_id FROM resolve_object_space($1, $2, $3, $4)',
      [userId, organizationId, objectType, id],
    );
    const row = rows[0];
    if (!row) throw notFound();
    return row.space_id;
  });
}
