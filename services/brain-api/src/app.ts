import Fastify, { type FastifyError, type FastifyInstance, type RouteOptions } from 'fastify';
import websocket from '@fastify/websocket';
import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import { LOCAL_ISSUER } from '@robbie-brain/domain';
import { RealtimeTicketRequest, RealtimeTicketResponse } from '@robbie-brain/contracts';
import type { ApiConfig } from './platform/config.js';
import { ProblemError, forbidden } from './platform/problem.js';
import { initRequestContext } from './platform/request-context.js';
import { createAuthHook } from './platform/auth-hook.js';
import { DevIssuerProvider } from './modules/identity/infrastructure/dev-issuer.js';
import { SqlPrincipalResolver } from './modules/identity/infrastructure/principal-resolver.js';
import type { IdentityProvider } from './modules/identity/application/identity-provider.js';
import { Broadcaster, type Authorize } from './modules/journal/infrastructure/broadcaster.js';
import { RealtimeTickets } from './modules/journal/application/realtime-tickets.js';
import { registerRoutes } from './routes/index.js';
import { buildQueryEmbedder } from './modules/retrieval/infrastructure/query-embedder.js';
import { buildCrossEncoder } from './modules/retrieval/infrastructure/cross-encoder.js';
import { registerMissionNoteRoutes } from './routes/mission-notes.js';
import { registerMissionRoutes } from './routes/missions.js';
import { registerWorkerRoutes } from './routes/workers.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { registerClientCommandRoutes } from './routes/client-commands.js';
import { registerDeviceAuthRoutes, registerDeviceRoutes } from './routes/devices.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerNoteRoutes } from './routes/notes.js';
import { registerAgentRoutes } from './routes/agents.js';
import { registerAccountAuthRoutes, registerAccountRoutes } from './routes/accounts.js';
import {
  DEVICE_SESSION_ISSUER,
  DeviceSessions,
} from './modules/identity/application/device-sessions.js';
import { LocalAccounts } from './modules/identity/application/local-accounts.js';
import { sqlRefusal } from './platform/sql-refusal.js';
import { FilesystemObjectStore, type ObjectStore } from './platform/object-store.js';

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
  /** Null when people sign in only with local accounts (ADR 0026). */
  identityProvider: IdentityProvider | null;
  realtimeTickets: RealtimeTickets;
  store: ObjectStore;
  /** Present when device credentials are configured (spec §7.5); tests mint tokens with it. */
  deviceSessions: DeviceSessions | null;
}

/** How often open change streams are checked with nothing having happened. */
const STREAM_SWEEP_MS = 60_000;

export async function buildApp(options: BuildOptions): Promise<BuiltApp> {
  const { config, pool } = options;

  const identityProvider =
    options.identityProvider ??
    (config.devIssuerSecret
      ? new DevIssuerProvider({
          issuer: config.oidcIssuer,
          audience: config.oidcAudience,
          secret: config.devIssuerSecret,
        })
      : null);
  // An identity is an issuer and a subject. A provider calling itself by one of our own names
  // could vouch for any local account.
  if (identityProvider && [LOCAL_ISSUER, DEVICE_SESSION_ISSUER].includes(identityProvider.issuer)) {
    throw new Error(
      `An identity provider cannot use the reserved issuer ${identityProvider.issuer}.`,
    );
  }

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
    // Whose X-Forwarded-For is believed when working out `request.ip`, which the limits on
    // signing in are counted by. Nobody's unless named: the header is the caller's to write.
    trustProxy: config.trustedProxies?.length ? config.trustedProxies : false,
    // Reject unknown body fields rather than ignoring them: a typo'd field name that is
    // silently dropped is how a client thinks it set `sensitivity` and did not.
    ajv: { customOptions: { removeAdditional: false, allErrors: true } },
  });

  if (options.onRoute) {
    app.addHook('onRoute', options.onRoute);
  }

  await app.register(websocket);

  const authorizeStream: Authorize = (subscriber) =>
    withSystemTransaction(pool, async (client) => {
      const { rows } = await client.query<{ spaces: string[] | null }>(
        'SELECT realtime_scope($1, $2, $3::uuid[], $4, $5) AS spaces',
        [
          subscriber.userId,
          subscriber.organizationId,
          [...subscriber.spaceIds],
          subscriber.sessionId ?? null,
          subscriber.deviceId ?? null,
        ],
      );
      return rows[0]?.spaces ?? null;
    });
  const broadcaster = new Broadcaster(authorizeStream);
  // For what ends without a request to this process: a session reaching its limit, or the
  // command line on the server.
  const sweep = setInterval(() => void broadcaster.recheck(), STREAM_SWEEP_MS);
  sweep.unref();
  app.addHook('onClose', async () => clearInterval(sweep));
  const realtimeTickets = new RealtimeTickets();
  // ADR 0009 — the filesystem backend for the personal profile. The S3 one is the VPS
  // profile, and nothing above this line knows which is in use.
  const store: ObjectStore = new FilesystemObjectStore(config.objectStoreRoot);
  const queryEmbedder = buildQueryEmbedder(config.embedding ?? { provider: 'hashing' });
  const crossEncoder = buildCrossEncoder(config.rerank ?? {});
  const principalResolver = new SqlPrincipalResolver(pool);

  /*
   * Device credentials are opt-in only in the sense that they need a signing secret, and the
   * local profile already has one. An installation without either secret gets no device routes
   * rather than a half-working pairing screen — a phone that can enroll and then cannot mint a
   * token is a worse failure than one that is told device auth is unavailable.
   */
  const deviceSessions = config.deviceTokenSecret
    ? new DeviceSessions({
        secret: config.deviceTokenSecret,
        audience: config.oidcAudience,
        ttlSeconds: config.deviceTokenTtlSeconds,
      })
    : null;

  const accounts = new LocalAccounts(pool);

  const authenticate = createAuthHook({
    ...(identityProvider ? { identityProvider } : {}),
    principalResolver,
    pool,
    ...(deviceSessions ? { deviceSessions } : {}),
  });

  app.addHook('onRequest', async (request, reply) => {
    initRequestContext(request, reply);
  });

  // RFC 9457 for every error, including validation failures Fastify raises itself.
  app.setErrorHandler((raised: FastifyError, request, reply) => {
    const error = sqlRefusal(raised) ?? raised;
    if (error instanceof ProblemError) {
      const wait = error.problem.retry_after_seconds;
      if (wait !== undefined) void reply.header('retry-after', String(wait));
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
      await registerRoutes(scoped, {
        pool,
        broadcaster,
        queryEmbedder,
        ...(crossEncoder
          ? {
              crossEncoder,
              crossEncoderWeight: config.rerank?.weight,
              crossEncoderDepth: config.rerank?.depth,
            }
          : {}),
      });
      await registerMissionRoutes(scoped, { pool, broadcaster });
      await registerMissionNoteRoutes(scoped, { pool, broadcaster });
      await registerRealtimeTickets(scoped, { pool, realtimeTickets });
      await registerVoiceRoutes(scoped, { pool, store, broadcaster });
      await registerClientCommandRoutes(scoped, { pool, broadcaster });
      await registerNotificationRoutes(scoped, { pool });
      await registerNoteRoutes(scoped, { pool, broadcaster });
      await registerDeviceRoutes(scoped, { pool, broadcaster });
      await registerAccountRoutes(scoped, { pool, accounts, broadcaster });
      await registerAgentRoutes(scoped, { pool });
    },
    { prefix: '' },
  );

  // Registered outside the user-auth scope: worker endpoints authenticate their own client
  // credentials and must never accept a human session (§7.5).
  await registerWorkerRoutes(app, { pool, config, store, broadcaster });

  // Also outside it, and for the mirror-image reason: enrolling a device and minting its token
  // happen before any session exists. They authenticate a private key against a nonce instead.
  if (deviceSessions) {
    await registerDeviceAuthRoutes(app, { pool, deviceSessions });
  }

  await registerAccountAuthRoutes(app, { accounts, broadcaster });

  await registerRealtime(app, { broadcaster, realtimeTickets, authorize: authorizeStream });

  return { app, broadcaster, identityProvider, realtimeTickets, store, deviceSessions };
}

/**
 * POST /v1/realtime/tickets (spec §17.2).
 *
 * Runs inside the authenticated scope, so by the time it is reached the caller's token,
 * organization and membership have all been checked by the same hook every other route uses.
 * It exchanges that proof for a ticket that opens exactly one socket.
 *
 * The requested spaces are verified here rather than at redemption: this is the request that
 * has a principal to check them against, and pinning the scope into the ticket is what stops
 * the socket naming its own spaces later.
 */
async function registerRealtimeTickets(
  app: FastifyInstance,
  deps: { pool: Pool; realtimeTickets: RealtimeTickets },
): Promise<void> {
  app.post(
    '/v1/realtime/tickets',
    { schema: { body: RealtimeTicketRequest, response: { 201: RealtimeTicketResponse } } },
    async (request, reply) => {
      const { space_ids: spaceIds } = request.body as RealtimeTicketRequest;
      const principal = request.ctx.principal;
      const organizationId = request.ctx.organizationId;

      if (!principal || principal.kind !== 'user' || !organizationId) {
        throw forbidden('Only a signed-in person can open a change stream.');
      }

      const permitted = await withTenantTransaction(
        deps.pool,
        { userId: principal.userId, organizationId, spaceIds },
        async (client) => {
          const { rows } = await client.query<{ id: string }>(
            'SELECT id FROM spaces WHERE id = ANY($1::uuid[])',
            [spaceIds],
          );
          return rows.map((row) => row.id);
        },
      );

      // RLS answers the membership question: a space the caller cannot reach simply is not in
      // the result. Refusing rather than silently narrowing keeps §3.6's rule — no implicit
      // scope — true for the change stream too.
      if (permitted.length !== spaceIds.length) {
        throw forbidden('One or more requested spaces are not accessible.');
      }

      const issued = deps.realtimeTickets.issue({
        userId: principal.userId,
        organizationId,
        spaceIds: permitted,
        ...(request.ctx.localSessionId ? { sessionId: request.ctx.localSessionId } : {}),
        ...(request.ctx.viaDeviceSession && principal.deviceId
          ? { deviceId: principal.deviceId }
          : {}),
      });

      reply.code(201);
      return { ticket: issued.ticket, expires_in: issued.expiresIn };
    },
  );
}

/**
 * WS /v1/realtime (spec §17.2).
 *
 * A WebSocket cannot carry an Authorization header from a browser, so something must travel in
 * the URL. It is a single-use ticket rather than the bearer token: a ticket opens one stream
 * for a few seconds, where a token in a URL is replayable against the whole REST API and is
 * copied into every access log and proxy trace on the way.
 *
 * The subscription is pinned to the scope minted into the ticket — it is never taken from the
 * query string and never widened by a later client message, because a socket that can re-scope
 * itself is a socket that can be talked into another tenant's stream.
 */
async function registerRealtime(
  app: FastifyInstance,
  deps: { broadcaster: Broadcaster; realtimeTickets: RealtimeTickets; authorize: Authorize },
): Promise<void> {
  app.get('/v1/realtime', { websocket: true }, async (socket, request) => {
    const url = new URL(request.url, 'http://localhost');
    const ticket = url.searchParams.get('ticket');

    const close = (code: number, reason: string) => {
      socket.send(JSON.stringify({ type: 'error', reason }));
      socket.close(code, reason);
    };

    if (!ticket) {
      close(4400, 'a ticket from POST /v1/realtime/tickets is required');
      return;
    }

    // One redemption, and the scope comes back with it. Nothing here reads the query string
    // for an organization or a space: those were fixed when the ticket was minted, by a
    // request that had a principal to check them against.
    const scope = deps.realtimeTickets.redeem(ticket);
    if (!scope) {
      // Unknown, expired and already-used are one answer on purpose. Distinguishing them tells
      // a caller which half of a guess was right.
      close(4401, 'ticket is not valid');
      return;
    }

    // Seconds may have passed since the ticket was issued, and access can end in any of them.
    const readable = await deps.authorize({ ...scope, spaceIds: new Set(scope.spaceIds) });
    if (!readable?.length) {
      close(4401, 'ticket is not valid');
      return;
    }
    // The client may have gone while that was asked. Its close event has then already fired.
    if (socket.readyState !== socket.OPEN) return;

    const permitted = new Set(readable);
    const organizationId = scope.organizationId;

    const unsubscribe = deps.broadcaster.subscribe(crypto.randomUUID(), {
      organizationId,
      // Carried so a change addressed to one person — a notification (§5.1) — reaches only
      // their own sockets, and not everyone who can read the space it happens to mention.
      userId: scope.userId,
      spaceIds: permitted,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope.deviceId ? { deviceId: scope.deviceId } : {}),
      close: () => close(4401, 'access has ended'),
      send: (change) => socket.send(JSON.stringify({ type: 'change', ...change })),
    });

    socket.send(JSON.stringify({ type: 'ready', space_ids: [...permitted] }));
    socket.on('close', unsubscribe);
    socket.on('error', unsubscribe);
  });
}
