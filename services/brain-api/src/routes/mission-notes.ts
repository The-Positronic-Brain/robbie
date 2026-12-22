import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import {
  LinkNoteBody,
  MissionNoteResult,
  MissionSuggestionList,
  NoteDecisionBody,
  NoteMissions,
  ProblemDetails,
  SetMissionEntitiesBody,
  SetMissionEntitiesResult,
} from '@robbie-brain/contracts';
import {
  executeCommand,
  type CommandHandler,
  type CommandOutput,
} from '../modules/journal/application/command-bus.js';
import {
  dismissNoteHandler,
  linkNoteHandler,
  setMissionEntitiesHandler,
  unlinkNoteHandler,
  type MissionNotePayload,
  type MissionNoteResult as NoteResult,
} from '../modules/missions/application/note-handlers.js';
import {
  getNoteMissions,
  listMissionSuggestions,
} from '../modules/missions/application/note-queries.js';
import { forbidden } from '../platform/problem.js';
import {
  actor,
  readContext,
  resolveObjectSpace,
  spaceIdsFrom,
  type RouteDeps,
} from './missions.js';

const Id = Type.String({ format: 'uuid' });
const COMMAND_PROBLEMS = {
  400: ProblemDetails,
  403: ProblemDetails,
  404: ProblemDetails,
  409: ProblemDetails,
};

/** Which notes belong to a mission, what it is about, and what may belong (ADR 0027). */
export async function registerMissionNoteRoutes(
  app: FastifyInstance,
  { pool, broadcaster }: RouteDeps,
): Promise<void> {
  /** Runs one of these commands in the mission's own space, as the person asking. */
  const run = async <P, R>(
    request: FastifyRequest,
    missionId: string,
    commandType: string,
    clientCommandId: string,
    payload: P,
    handler: CommandHandler<P, R>,
  ): Promise<CommandOutput<R>> => {
    const { organizationId, actor: who } = actor(request);
    // Before the mission is looked up, so an agent learns nothing about which ids exist.
    if (who.type !== 'user') {
      throw forbidden(
        'Only a person can say which notes belong to a mission, or what it is about.',
      );
    }
    const spaceId = await resolveObjectSpace(pool, organizationId, 'mission', missionId, request);
    const output = await executeCommand(
      pool,
      {
        clientCommandId,
        commandType,
        organizationId,
        spaceId,
        actor: who,
        payload,
        requestId: request.ctx.requestId,
        traceId: request.ctx.traceId,
      },
      handler,
    );
    for (const change of output.published) {
      broadcaster.publish(organizationId, {
        sequence: change.sequence,
        eventType: change.eventType,
        spaceId: change.spaceId,
        payload: change.payload,
      });
    }
    return output;
  };

  const decide = async (
    request: FastifyRequest,
    commandType: string,
    payload: MissionNotePayload,
    handler: CommandHandler<MissionNotePayload, NoteResult>,
  ) => {
    const { client_command_id } = request.body as typeof NoteDecisionBody.static;
    const output = await run(
      request,
      payload.missionId,
      commandType,
      client_command_id,
      payload,
      handler,
    );
    return {
      mission_id: output.result.missionId,
      evidence_id: output.result.evidenceId,
      linked: output.result.linked,
      status: output.status,
    };
  };

  app.post(
    '/v1/missions/:id/notes',
    {
      schema: {
        operationId: 'linkMissionNote',
        description:
          'Say that a note belongs to a mission (ADR 0027). Both must be in one space; a note ' +
          'can belong to several missions. Needs no `expected_version`, does not change the ' +
          "mission's version, and moves its revision. The note's accepted claims join the " +
          "mission's context pack, marked as coming from a linked note. People only.",
        params: Type.Object({ id: Id }),
        body: LinkNoteBody,
        response: { 200: MissionNoteResult, ...COMMAND_PROBLEMS },
      },
    },
    (request) =>
      decide(
        request,
        'mission.link_note',
        {
          missionId: (request.params as { id: string }).id,
          evidenceId: (request.body as typeof LinkNoteBody.static).evidence_id,
        },
        linkNoteHandler,
      ),
  );

  const NoteParams = Type.Object({ id: Id, evidenceId: Id });
  const target = (request: FastifyRequest): MissionNotePayload => {
    const { id, evidenceId } = request.params as typeof NoteParams.static;
    return { missionId: id, evidenceId };
  };

  app.post(
    '/v1/missions/:id/notes/:evidenceId/unlink',
    {
      schema: {
        operationId: 'unlinkMissionNote',
        description:
          'Take a note out of a mission. It is not suggested for that mission again; linking it ' +
          'by hand still works. A note that is not linked is left as it is. People only.',
        params: NoteParams,
        body: NoteDecisionBody,
        response: { 200: MissionNoteResult, ...COMMAND_PROBLEMS },
      },
    },
    (request) => decide(request, 'mission.unlink_note', target(request), unlinkNoteHandler),
  );

  app.post(
    '/v1/missions/:id/notes/:evidenceId/dismiss',
    {
      schema: {
        operationId: 'dismissMissionNote',
        description:
          'Refuse a suggestion: this note is not suggested for this mission again. 409 when the ' +
          'note has been linked meanwhile, which only unlinking undoes. People only.',
        params: NoteParams,
        body: NoteDecisionBody,
        response: { 200: MissionNoteResult, ...COMMAND_PROBLEMS },
      },
    },
    (request) => decide(request, 'mission.dismiss_note', target(request), dismissNoteHandler),
  );

  app.post(
    '/v1/missions/:id/entities',
    {
      schema: {
        operationId: 'setMissionEntities',
        description:
          'Say what a mission is about: the entities of its space given here, replacing the ones ' +
          'before. The strongest signal there is for suggesting notes. People only.',
        params: Type.Object({ id: Id }),
        body: SetMissionEntitiesBody,
        response: { 200: SetMissionEntitiesResult, ...COMMAND_PROBLEMS },
      },
    },
    async (request) => {
      const missionId = (request.params as { id: string }).id;
      const body = request.body as typeof SetMissionEntitiesBody.static;
      const output = await run(
        request,
        missionId,
        'mission.set_entities',
        body.client_command_id,
        { missionId, entityIds: body.entity_ids },
        setMissionEntitiesHandler,
      );
      return {
        mission_id: missionId,
        entity_ids: output.result.entityIds,
        status: output.status,
      };
    },
  );

  app.get(
    '/v1/evidence/:id/missions',
    {
      schema: {
        operationId: 'getNoteMissions',
        description:
          'The missions a note belongs to, and the open ones it may belong to with the reason ' +
          'for each. Suggestions are computed for this request and never stored.',
        params: Type.Object({ id: Id }),
        response: { 200: NoteMissions, 403: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const { organizationId } = readContext(request, []);
      const spaceId = await resolveObjectSpace(pool, organizationId, 'evidence', id, request);
      return getNoteMissions(pool, readContext(request, [spaceId]), id);
    },
  );

  app.get(
    '/v1/mission-suggestions',
    {
      schema: {
        operationId: 'listMissionSuggestions',
        description:
          'Notes in the named spaces that may belong to an open mission and that nobody has ' +
          'decided about, newest first, each with at most three missions and the reason for ' +
          'each. Follow `next_cursor` until it is null: a page can be short, or empty, and ' +
          'still have a next one.',
        querystring: Type.Object({
          space_ids: Type.String({ description: 'Comma-separated space ids. Required.' }),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
          cursor: Type.Optional(Type.String()),
        }),
        response: { 200: MissionSuggestionList, 400: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request) => {
      const query = request.query as { space_ids: string; limit?: number; cursor?: string };
      return listMissionSuggestions(pool, readContext(request, spaceIdsFrom(query.space_ids)), {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      });
    },
  );
}
