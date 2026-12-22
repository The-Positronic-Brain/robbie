import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import { randomUUID } from 'node:crypto';
import {
  NoteDeletionPreview,
  NoteDeletionResult,
  NoteDetail,
  NoteList,
  ProblemDetails,
  RenameNoteBody,
  RenameNoteResult,
  Timestamp,
  Uuid,
} from '@robbie-brain/contracts';
import { deleteNoteHandler, previewDeletion } from '../modules/evidence/application/delete-note.js';
import { executeCommand } from '../modules/journal/application/command-bus.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import { renameNoteHandler } from '../modules/evidence/application/rename-note.js';
import { getNote, listNotes } from '../modules/evidence/application/note-queries.js';
import { badRequest, forbidden, notFound } from '../platform/problem.js';
import { isUser } from '../modules/identity/domain/principal.js';

/** Every note of every kind. The voice-note routes in voice.ts stay as they are. */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUser(request: { ctx: { principal: unknown; organizationId: string | null } }) {
  const principal = request.ctx.principal;
  if (!principal || typeof principal !== 'object' || !isUser(principal as never)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { userId: (principal as { userId: string }).userId, organizationId };
}

export async function registerNoteRoutes(
  app: FastifyInstance,
  { pool, broadcaster }: { pool: Pool; broadcaster: Broadcaster },
): Promise<void> {
  // The narrow resolver of migration 0012: only spaces the caller can already reach, so a
  // note elsewhere, a deleted one and an id never issued are the same 404.
  const spaceOf = async (user: { userId: string; organizationId: string }, id: string) => {
    const spaceId = await withSystemTransaction(pool, async (client) => {
      const { rows } = await client.query<{ space_id: string }>(
        `SELECT space_id FROM resolve_object_space($1, $2, 'evidence', $3)`,
        [user.userId, user.organizationId, id],
      );
      return rows[0]?.space_id;
    });
    if (!spaceId) throw notFound();
    return spaceId;
  };

  app.get(
    '/v1/notes',
    {
      schema: {
        operationId: 'listNotes',
        description:
          'Notes of every kind in the given spaces, newest first by captured_at, then id.',
        querystring: Type.Object({
          space_ids: Type.String({
            description: 'Comma-separated. Spec §3.6 — no implicit scope.',
          }),
          kind: Type.Optional(Type.Union([Type.Literal('audio'), Type.Literal('text')])),
          mission_id: Type.Optional(Uuid),
          q: Type.Optional(
            Type.String({
              maxLength: 200,
              description:
                'Every word must appear in the title or the text. Case and accents are ignored.',
            }),
          ),
          before: Type.Optional(Timestamp),
          after: Type.Optional(Timestamp),
          cursor: Type.Optional(Type.String({ maxLength: 200 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        }),
        response: { 200: NoteList, 400: ProblemDetails },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const query = request.query as {
        space_ids: string;
        kind?: 'audio' | 'text';
        mission_id?: string;
        q?: string;
        before?: string;
        after?: string;
        cursor?: string;
        limit?: number;
      };
      const spaceIds = query.space_ids.split(',').filter(Boolean);
      if (spaceIds.length === 0) {
        throw badRequest('space_ids is required. There is no implicit scope (spec §3.6).');
      }
      if (!spaceIds.every((id) => UUID_RE.test(id))) {
        throw badRequest('`space_ids` must be a comma-separated list of ids.');
      }
      // PostgreSQL has no NUL in text and no year zero; both would otherwise be a 500.
      if (query.q?.includes('\0')) throw badRequest('`q` must not contain a NUL character.');
      if (query.before?.startsWith('0000') || query.after?.startsWith('0000')) {
        throw badRequest('`before` and `after` must be real instants.');
      }

      return listNotes(
        pool,
        { ...user, spaceIds },
        {
          ...(query.kind ? { kind: query.kind } : {}),
          ...(query.mission_id ? { missionId: query.mission_id } : {}),
          ...(query.q !== undefined ? { q: query.q } : {}),
          ...(query.before !== undefined ? { before: query.before } : {}),
          ...(query.after !== undefined ? { after: query.after } : {}),
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        },
      );
    },
  );

  app.get(
    '/v1/notes/:id',
    {
      schema: {
        operationId: 'getNote',
        description: 'One note of any kind with its text segments.',
        params: Type.Object({ id: Uuid }),
        response: { 200: NoteDetail, 404: ProblemDetails },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const { id } = request.params as { id: string };
      const spaceId = await spaceOf(user, id);
      return getNote(pool, { ...user, spaceIds: [spaceId] }, id);
    },
  );

  app.get(
    '/v1/evidence/:evidenceId/deletion',
    {
      schema: {
        operationId: 'noteDeletion',
        description: 'What deleting this note now would do, and whether the caller may.',
        params: Type.Object({ evidenceId: Uuid }),
        response: { 200: NoteDeletionPreview, 404: ProblemDetails },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const { evidenceId } = request.params as { evidenceId: string };
      const spaceId = await spaceOf(user, evidenceId);
      return withTenantTransaction(pool, { ...user, spaceIds: [spaceId] }, (client) =>
        previewDeletion(client, evidenceId),
      );
    },
  );

  app.delete(
    '/v1/evidence/:evidenceId',
    {
      schema: {
        operationId: 'deleteNote',
        description:
          'Erase a note and every copy of its words, for good. Claims that rest only on it go ' +
          'with it; others that cite it are marked for review. There is no undo.',
        params: Type.Object({ evidenceId: Uuid }),
        response: { 200: NoteDeletionResult, 403: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const { evidenceId } = request.params as { evidenceId: string };
      const spaceId = await spaceOf(user, evidenceId);
      const output = await executeCommand(
        pool,
        {
          // Online only and never replayed: a second delete finds nothing and is a 404.
          clientCommandId: randomUUID(),
          commandType: 'evidence.delete',
          organizationId: user.organizationId,
          spaceId,
          actor: { type: 'user', id: user.userId },
          payload: { evidenceId },
          erases: true,
          requestId: request.id,
        },
        deleteNoteHandler,
      );
      for (const event of output.published) broadcaster.publish(user.organizationId, event);
      return output.result;
    },
  );

  app.patch(
    '/v1/evidence/:evidenceId',
    {
      schema: {
        operationId: 'renameNote',
        description:
          'Name a note, or clear the name to go back to the automatic one. Whoever may write ' +
          'in its space; agents may not.',
        params: Type.Object({ evidenceId: Uuid }),
        body: RenameNoteBody,
        response: {
          200: RenameNoteResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request) => {
      const user = requireUser(request);
      const { evidenceId } = request.params as { evidenceId: string };
      const title = (request.body as RenameNoteBody).title?.trim() || null;
      if (title !== null && /\p{Cc}/u.test(title)) {
        throw badRequest('A name cannot hold control characters.');
      }

      const output = await executeCommand(
        pool,
        {
          // Repeating a name changes nothing, so a retry needs no id of its own.
          clientCommandId: randomUUID(),
          commandType: 'evidence.rename',
          organizationId: user.organizationId,
          spaceId: await spaceOf(user, evidenceId),
          actor: { type: 'user', id: user.userId },
          payload: { evidenceId, title },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        renameNoteHandler,
      );
      for (const event of output.published) broadcaster.publish(user.organizationId, event);
      return { title: output.result.title, title_is_auto: output.result.titleIsAuto };
    },
  );
}
