import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import {
  CaptureAccepted,
  CreateCaptureBody,
  MeResponse,
  ProblemDetails,
  SearchRequest,
  SearchResponse,
} from '@robbie-brain/contracts';
import { executeCommand } from '../modules/journal/application/command-bus.js';
import { readChanges } from '../modules/journal/application/changes.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import { createCaptureHandler } from '../modules/evidence/application/create-capture.js';
import { hybridSearch, type CrossEncoder } from '../modules/retrieval/application/hybrid-search.js';
import {
  EmbeddingUnavailable,
  type QueryEmbedder,
} from '../modules/retrieval/infrastructure/query-embedder.js';
import { badRequest, forbidden, notFound, scopeRequired } from '../platform/problem.js';
import { isUser } from '../modules/identity/domain/principal.js';

interface RouteDeps {
  pool: Pool;
  broadcaster: Broadcaster;
  queryEmbedder: QueryEmbedder;
  /** Absent means the final cross-encoder stage of hybrid search does not run. */
  crossEncoder?: CrossEncoder;
  crossEncoderWeight?: number | undefined;
  crossEncoderDepth?: number | undefined;
}

/** Every scoped route needs the caller as a user; service principals use /v1/workers/*. */
function requireUser(request: { ctx: { principal: unknown; organizationId: string | null } }) {
  const principal = request.ctx.principal;
  if (!principal || typeof principal !== 'object' || !isUser(principal as never)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { user: principal as { userId: string; deviceId: string | null }, organizationId };
}

export async function registerRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const { pool, broadcaster, queryEmbedder, crossEncoder } = deps;

  app.get(
    '/v1/me',
    {
      schema: {
        operationId: 'getMe',
        description: 'The authenticated user, their organizations and reachable spaces.',
        response: { 200: MeResponse, 401: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const scope = { userId: user.userId, organizationId, spaceIds: [] };

      return withTenantTransaction(pool, scope, async (client) => {
        const userRow = await client.query<{
          id: string;
          display_name: string;
          email: string | null;
        }>('SELECT user_id AS id, display_name, email FROM resolve_auth_identity($1, $2)', [
          (request.ctx.principal as { issuer: string }).issuer,
          (request.ctx.principal as { subject: string }).subject,
        ]);

        const account = await client.query<{ username: string | null }>(
          'SELECT username FROM users WHERE id = $1',
          [user.userId],
        );

        const orgs = await client.query('SELECT * FROM list_user_organizations($1)', [user.userId]);
        const spaces = await client.query('SELECT * FROM list_user_spaces($1, $2)', [
          user.userId,
          organizationId,
        ]);

        const me = userRow.rows[0];
        if (!me) throw notFound();

        return {
          user: {
            id: me.id,
            display_name: me.display_name,
            email: me.email,
            username: account.rows[0]?.username ?? null,
            created_at: new Date().toISOString(),
          },
          device_id: user.deviceId,
          organizations: orgs.rows,
          spaces: spaces.rows,
        };
      });
    },
  );

  app.get(
    '/v1/organizations',
    {
      schema: {
        operationId: 'listOrganizations',
        description: 'Organizations the authenticated user belongs to.',
        response: { 401: ProblemDetails },
      },
    },
    async (request) => {
      const { user } = requireUser(request);
      return withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query('SELECT * FROM list_user_organizations($1)', [
          user.userId,
        ]);
        return { items: rows, next_cursor: null };
      });
    },
  );

  app.get(
    '/v1/spaces',
    {
      schema: {
        operationId: 'listSpaces',
        description: 'Spaces the user can reach in the selected organization.',
        response: { 401: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      return withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query('SELECT * FROM list_user_spaces($1, $2)', [
          user.userId,
          organizationId,
        ]);
        return { items: rows, next_cursor: null };
      });
    },
  );

  app.post(
    '/v1/captures',
    {
      schema: {
        operationId: 'createCapture',
        description:
          'Capture evidence into exactly one space. Idempotent on client_command_id (spec §10.4).',
        body: CreateCaptureBody,
        response: {
          // 201 for a new capture, 200 when an idempotent replay returned the original
          // result (spec §10.4). Both carry the same body.
          200: CaptureAccepted,
          201: CaptureAccepted,
          400: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as typeof CreateCaptureBody.static;

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'capture.create',
          organizationId,
          spaceId: body.space_id,
          // The device is the authenticated one, never the body's: a client-chosen id could name
          // a device that is not registered (a 500 on the foreign key) or one that belongs to
          // someone else, and the journal would then say that device acted. `device_id` in the
          // body is kept for compatibility and is honoured only when it matches the principal.
          actor: {
            type: 'user',
            id: user.userId,
            deviceId: body.device_id === user.deviceId ? body.device_id : user.deviceId,
          },
          payload: {
            kind: body.kind,
            ...(body.text !== undefined ? { text: body.text } : {}),
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.media_type !== undefined ? { mediaType: body.media_type } : {}),
            ...(body.source_type !== undefined ? { sourceType: body.source_type } : {}),
            ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
            ...(body.occurred_at !== undefined ? { occurredAt: body.occurred_at } : {}),
            ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
            ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        createCaptureHandler,
      );

      // Step 12 of §10.2 — publish only after the transaction committed, so a subscriber can
      // never observe a change that a rollback erased.
      for (const change of output.published) {
        broadcaster.publish(organizationId, {
          sequence: change.sequence,
          eventType: change.eventType,
          spaceId: change.spaceId,
          payload: change.payload,
        });
      }

      void reply.code(output.status === 'replayed' ? 200 : 201);
      return {
        evidence_id: output.result.evidenceId,
        command_id: output.commandId,
        status: output.status,
        ingest_state: output.result.ingestState,
        content_hash: output.result.contentHash,
        space_id: body.space_id,
        created_at: output.result.createdAt,
      };
    },
  );

  app.post(
    '/v1/search',
    {
      schema: {
        operationId: 'search',
        description:
          'Lexical search within an explicit list of spaces. Returns citations (spec §12.1).',
        body: SearchRequest,
        response: { 200: SearchResponse, 400: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as typeof SearchRequest.static;
      const strategy = body.strategy ?? 'hybrid';

      /**
       * Queries are embedded inline rather than through the job queue: §25 budgets hybrid
       * search at p95 < 1.5 s, and a queue round-trip would spend most of that on scheduling.
       * The embedder speaks the same model the compute worker used for documents (ADR 0013); if
       * a configured semantic endpoint cannot answer, search degrades to lexical and says why
       * rather than failing — or worse, falling back to a different model's vectors.
       */
      let queryVector: number[] | undefined;
      let embeddingFailure: string | undefined;
      if (strategy !== 'lexical') {
        try {
          queryVector = await queryEmbedder.embed(body.query);
        } catch (error) {
          if (!(error instanceof EmbeddingUnavailable)) throw error;
          embeddingFailure = error.message;
        }
      }

      return hybridSearch(
        pool,
        { userId: user.userId, organizationId },
        {
          query: body.query,
          spaceIds: body.space_ids,
          strategy,
          ...(body.expand ? { expand: true } : {}),
          ...(queryVector ? { queryVector, modelId: queryEmbedder.modelId } : {}),
          ...(embeddingFailure ? { embeddingFailure } : {}),
          ...(crossEncoder
            ? {
                crossEncoder,
                ...(deps.crossEncoderWeight !== undefined
                  ? { crossEncoderWeight: deps.crossEncoderWeight }
                  : {}),
                ...(deps.crossEncoderDepth !== undefined
                  ? { crossEncoderDepth: deps.crossEncoderDepth }
                  : {}),
              }
            : {}),
          ...(body.limit !== undefined ? { limit: body.limit } : {}),
          ...(body.as_of !== undefined ? { asOf: body.as_of } : {}),
          ...(body.max_sensitivity !== undefined ? { maxSensitivity: body.max_sensitivity } : {}),
          ...(body.source_types !== undefined ? { sourceTypes: body.source_types } : {}),
        },
      );
    },
  );

  app.get(
    '/v1/changes',
    {
      schema: {
        operationId: 'getChanges',
        description: 'Replay events after an opaque cursor, scoped to explicit spaces.',
        querystring: Type.Object({
          cursor: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
          space_ids: Type.String({ description: 'Comma-separated space ids. Required.' }),
        }),
        response: { 400: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const query = request.query as { cursor?: string; limit?: number; space_ids: string };
      const spaceIds = query.space_ids.split(',').filter(Boolean);
      if (spaceIds.length === 0) {
        throw scopeRequired('`space_ids` must name at least one space.');
      }
      return readChanges(
        pool,
        { userId: user.userId, organizationId, spaceIds },
        {
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        },
      );
    },
  );

  app.get(
    '/v1/audit',
    {
      schema: {
        operationId: 'getAudit',
        description: 'Append-only audit trail for the selected organization (spec §19.2).',
        querystring: Type.Object({
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          space_ids: Type.Optional(Type.String()),
        }),
        response: { 401: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const query = request.query as { limit?: number; space_ids?: string };
      const spaceIds = query.space_ids?.split(',').filter(Boolean) ?? [];

      return withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds },
        async (client) => {
          const { rows } = await client.query(
            `SELECT id, organization_id, space_id, actor_type, actor_id, action, resource_type,
                    resource_id, outcome, command_id, request_id, trace_id, detail, occurred_at
             FROM audit_entries
             WHERE organization_id = $1
             ORDER BY occurred_at DESC
             LIMIT $2`,
            [organizationId, Math.min(query.limit ?? 50, 200)],
          );
          return { items: rows, next_cursor: null };
        },
      );
    },
  );
}
