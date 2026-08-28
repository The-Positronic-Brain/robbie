import Fastify, { type FastifyError, type FastifyInstance, type RouteOptions } from 'fastify';
import websocket from '@fastify/websocket';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie/db';
import type { ApiConfig } from './platform/config.js';
import { ProblemError } from './platform/problem.js';
import { initRequestContext } from './platform/request-context.js';
import { createAuthHook } from './platform/auth-hook.js';
import { DevIssuerProvider } from './modules/identity/infrastructure/dev-issuer.js';
import { SqlPrincipalResolver } from './modules/identity/infrastructure/principal-resolver.js';
import type { IdentityProvider } from './modules/identity/application/identity-provider.js';
import { Broadcaster } from './modules/journal/infrastructure/broadcaster.js';
import { registerRoutes } from './routes/index.js';
import { registerMissionRoutes } from './routes/missions.js';
import { registerWorkerRoutes } from './routes/workers.js';

export interface BuildOptions {
  config: ApiConfig;
  pool: Pool;
  /** Injectable so tests and a future Zitadel adapter substitute without touching routes. */
  identityProvider?: IdentityProvider;
  /**
   * Called for every route as it is registered, before the server is ready. The OpenAPI
   * generator uses this to read the same schema objects Fastify validates against, which is
   * what keeps the published contract from drifting away from the implementation.
   */
  onRoute?: (route: RouteOptions) => void;
}

export interface BuiltApp {
  app: FastifyInstance;
  broadcaster: Broadcaster;
  identityProvider: IdentityProvider;
}

export async function buildApp(options: BuildOptions): Promise<BuiltApp> {
  const { config, pool } = options;

  const identityProvider =
    options.identityProvider ??
    (() => {
      if (!config.devIssuerSecret) {
        throw new Error(
          'No identity provider configured. Set ROBBIE_DEV_ISSUER_SECRET for local ' +
            'development, or supply an OIDC provider adapter (spec §7.5).',
        );
      }
      return new DevIssuerProvider({
        issuer: config.oidcIssuer,
        audience: config.oidcAudience,
        secret: config.devIssuerSecret,
      });
    })();

  const app = Fastify({
    logger: {
      level: config.logLevel,
      // Spec §24 — log IDs, never content. The default serializers would happily print a
      // request body containing captured text; these replace them with the fields §24 lists.
      serializers: {
        req: (request) => ({
          method: request.method,
          url: request.url.split('?')[0],
          request_id: request.ctx?.requestId,
          trace_id: request.ctx?.traceId,
          organization_id: request.ctx?.organizationId,
        }),
      },
    },
    genReqId: () => crypto.randomUUID(),
    // Reject unknown body fields rather than ignoring them: a typo'd field name that is
    // silently dropped is how a client thinks it set `sensitivity` and did not.
    ajv: { customOptions: { removeAdditional: false, allErrors: true } },
  });

  if (options.onRoute) {
    app.addHook('onRoute', options.onRoute);
  }

  await app.register(websocket);

  const broadcaster = new Broadcaster();
  const principalResolver = new SqlPrincipalResolver(pool);
  const authenticate = createAuthHook({ identityProvider, principalResolver, pool });

  app.addHook('onRequest', async (request, reply) => {
    initRequestContext(request, reply);
  });

  // RFC 9457 for every error, including validation failures Fastify raises itself.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ProblemError) {
      void reply
        .code(error.problem.status)
        .type('application/problem+json')
        .send({ ...error.problem, request_id: request.ctx?.requestId });
      return;
    }

    // Fastify raises its own errors for schema validation, malformed JSON, unsupported
    // content types and payload limits. They already carry the right status; collapsing them
    // into a 500 would tell a client its own bad request was our fault.
    const status = error.statusCode ?? 500;
    if (error.validation || (status >= 400 && status < 500)) {
      void reply
        .code(status)
        .type('application/problem+json')
        .send({
          type: error.validation
            ? 'https://docs.thepositronicbrain.org/problems/validation-failed'
            : 'about:blank',
          title: error.validation ? 'Validation Failed' : 'Bad Request',
          status,
          // Safe to echo: these messages describe the caller's own request, never stored data.
          detail: error.message,
          request_id: request.ctx?.requestId,
        });
      return;
    }

    request.log.error({ err: error, request_id: request.ctx?.requestId }, 'unhandled error');
    // Never echo an internal message: it can carry table names, ids or fragments of another
    // tenant's data (§8.4 — errors must not reveal what exists).
    void reply.code(500).type('application/problem+json').send({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      request_id: request.ctx?.requestId,
    });
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  await app.register(
    async (scoped) => {
      scoped.addHook('preHandler', authenticate);
      await registerRoutes(scoped, { pool, broadcaster });
      await registerMissionRoutes(scoped, { pool, broadcaster });
    },
    { prefix: '' },
  );

  // Registered outside the user-auth scope: worker endpoints authenticate their own client
  // credentials and must never accept a human session (§7.5).
  await registerWorkerRoutes(app, { pool, config });

  await registerRealtime(app, { pool, broadcaster, identityProvider, principalResolver });

  return { app, broadcaster, identityProvider };
}

/**
 * WS /v1/realtime (spec §17.2).
 *
 * A WebSocket cannot carry an Authorization header from a browser, so the token and scope
 * arrive as query parameters and are verified before the socket joins the broadcast set. The
 * subscription is pinned to the spaces proven at connect time — it is never widened by a
 * later client message, because a socket that can re-scope itself is a socket that can be
 * talked into another tenant's stream.
 */
async function registerRealtime(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    broadcaster: Broadcaster;
    identityProvider: IdentityProvider;
    principalResolver: SqlPrincipalResolver;
  },
): Promise<void> {
  app.get('/v1/realtime', { websocket: true }, async (socket, request) => {
    const url = new URL(request.url, 'http://localhost');
    const token = url.searchParams.get('access_token');
    const organizationId = url.searchParams.get('organization_id');
    const spaceIds = (url.searchParams.get('space_ids') ?? '').split(',').filter(Boolean);

    const close = (code: number, reason: string) => {
      socket.send(JSON.stringify({ type: 'error', reason }));
      socket.close(code, reason);
    };

    if (!token || !organizationId || spaceIds.length === 0) {
      close(4400, 'access_token, organization_id and space_ids are required');
      return;
    }

    let principal;
    try {
      const verified = await deps.identityProvider.verify(token);
      principal = await deps.principalResolver.resolve(verified);
    } catch {
      close(4401, 'invalid token');
      return;
    }
    if (!principal || principal.kind !== 'user') {
      close(4401, 'invalid token');
      return;
    }
    const userId = principal.userId;

    // Confirm every requested space against the same resolver the REST routes use, so the
    // socket cannot subscribe to a space the caller could not GET.
    const permitted = await withSystemTransaction(deps.pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM list_user_spaces($1, $2) WHERE id = ANY($3::uuid[])',
        [userId, organizationId, spaceIds],
      );
      return new Set(rows.map((r) => r.id));
    });

    if (permitted.size !== spaceIds.length) {
      close(4403, 'one or more requested spaces are not accessible');
      return;
    }

    const unsubscribe = deps.broadcaster.subscribe(crypto.randomUUID(), {
      organizationId,
      spaceIds: permitted,
      send: (change) => socket.send(JSON.stringify({ type: 'change', ...change })),
    });

    socket.send(JSON.stringify({ type: 'ready', space_ids: [...permitted] }));
    socket.on('close', unsubscribe);
    socket.on('error', unsubscribe);
  });
}
