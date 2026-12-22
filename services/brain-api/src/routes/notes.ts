import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import { NoteDetail, NoteList, ProblemDetails, Timestamp, Uuid } from '@robbie-brain/contracts';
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
  { pool }: { pool: Pool },
): Promise<void> {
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
      // The narrow resolver of migration 0012: only spaces the caller can already reach, so a
      // note elsewhere and an id never issued are the same 404.
      const spaceId = await withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query<{ space_id: string }>(
          `SELECT space_id FROM resolve_object_space($1, $2, 'evidence', $3)`,
          [user.userId, user.organizationId, id],
        );
        return rows[0]?.space_id;
      });
      if (!spaceId) throw notFound();
      return getNote(pool, { ...user, spaceIds: [spaceId] }, id);
    },
  );
}
