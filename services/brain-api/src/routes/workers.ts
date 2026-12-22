import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import { hkdfSync } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { SignJWT } from 'jose';
import type { Pool } from 'pg';
import {
  HeartbeatRequest,
  JobCompletion,
  JobFailure,
  LeaseRequest,
  LeaseResponse,
  ProblemDetails,
  TokenRequest,
  TokenResponse,
  WorkerRegistered,
  WorkerRegistration,
} from '@robbie-brain/contracts';
import {
  authenticateClient,
  completeJob,
  failJob,
  heartbeat,
  leaseJobs,
  registerWorker,
  resolveJobInput,
  type AuthenticatedWorker,
} from '../modules/models/application/worker-service.js';
import { unauthenticated } from '../platform/problem.js';
import type { ObjectStore } from '../platform/object-store.js';
import type { ApiConfig } from '../platform/config.js';

/**
 * Worker endpoints (spec §15.3).
 *
 * Mounted OUTSIDE the user authentication hook, because these callers are service principals
 * holding client credentials, not human sessions (§7.5). Each route authenticates its own
 * bearer token and resolves a worker principal — there is no path here that accepts a user
 * session, which is what keeps §7.5's "nunca sesiones humanas reutilizadas" true structurally
 * rather than by convention.
 */

interface WorkerRouteDeps {
  pool: Pool;
  config: ApiConfig;
  store: ObjectStore;
  /**
   * For the notifications a completing or dying job raises (§5.1). Optional: a worker that
   * finishes its job successfully must not be told it failed because nobody was listening.
   */
  broadcaster?: Broadcaster;
}

const WORKER_TOKEN_TTL_SECONDS = 3600;

export async function registerWorkerRoutes(
  app: FastifyInstance,
  deps: WorkerRouteDeps,
): Promise<void> {
  const { pool, config, store, broadcaster } = deps;

  /*
   * A production installation has no dev issuer, and signing with it alone left its worker unable
   * to authenticate at all. There the key is derived from the device secret, under its own label,
   * so neither kind of token can be presented as the other.
   */
  const secret = config.devIssuerSecret
    ? new TextEncoder().encode(config.devIssuerSecret)
    : config.deviceTokenSecret
      ? new Uint8Array(
          hkdfSync('sha256', config.deviceTokenSecret, 'robbie/worker-tokens', 'v1', 32),
        )
      : null;

  /**
   * Verifies a worker token and returns its principal.
   *
   * Tokens carry `principal_type: 'service_principal'`, and a token missing that claim is
   * rejected here — so a user's session token cannot be replayed against a worker endpoint
   * even though both are signed by the same issuer.
   */
  async function workerPrincipal(request: FastifyRequest): Promise<AuthenticatedWorker> {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ') || !secret) {
      throw unauthenticated('Expected a worker bearer token.');
    }
    const { jwtVerify } = await import('jose');
    try {
      const { payload } = await jwtVerify(header.slice(7).trim(), secret, {
        issuer: config.oidcIssuer,
        audience: config.oidcAudience,
      });
      if (
        payload.principal_type !== 'service_principal' ||
        typeof payload.sp_id !== 'string' ||
        typeof payload.org_id !== 'string'
      ) {
        throw new Error('not a service principal token');
      }
      return {
        servicePrincipalId: payload.sp_id,
        organizationId: payload.org_id,
        capabilities: Array.isArray(payload.capabilities) ? (payload.capabilities as string[]) : [],
      };
    } catch {
      throw unauthenticated('Token is not valid for worker access.');
    }
  }

  app.post(
    '/v1/auth/token',
    {
      schema: {
        operationId: 'issueWorkerToken',
        description:
          'Client-credentials grant for a service principal (spec §7.5). Human sessions use ' +
          'Authorization Code + PKCE against the configured OIDC provider instead.',
        body: TokenRequest,
        response: { 200: TokenResponse, 401: ProblemDetails },
      },
    },
    async (request) => {
      const body = request.body as typeof TokenRequest.static;
      const principal = await authenticateClient(pool, body.client_id, body.client_secret);
      if (!secret) throw unauthenticated('No token signing key is configured.');

      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        principal_type: 'service_principal',
        sp_id: principal.servicePrincipalId,
        org_id: principal.organizationId,
        capabilities: principal.capabilities,
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(config.oidcIssuer)
        .setAudience(config.oidcAudience)
        .setSubject(body.client_id)
        .setIssuedAt(now)
        // Short-lived (§19.2). A worker refreshes rather than holding a long-lived credential.
        .setExpirationTime(now + WORKER_TOKEN_TTL_SECONDS)
        .sign(secret);

      return {
        access_token: token,
        token_type: 'Bearer' as const,
        expires_in: WORKER_TOKEN_TTL_SECONDS,
      };
    },
  );

  app.post(
    '/v1/workers/register',
    {
      schema: {
        operationId: 'registerWorker',
        description:
          'Announce a worker and its capabilities. The requested sensitivity ceiling is ' +
          'clamped to what the service principal is permitted (spec §15.2).',
        body: WorkerRegistration,
        response: { 201: WorkerRegistered, 401: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request, reply) => {
      const principal = await workerPrincipal(request);
      const body = request.body as typeof WorkerRegistration.static;
      const result = await registerWorker(pool, principal, {
        name: body.name,
        capabilities: body.capabilities,
        ...(body.sensitivity_ceiling !== undefined
          ? { sensitivityCeiling: body.sensitivity_ceiling }
          : {}),
        ...(body.version !== undefined ? { version: body.version } : {}),
      });
      void reply.code(201);
      return {
        worker_id: result.workerId,
        organization_id: result.organizationId,
        sensitivity_ceiling: result.sensitivityCeiling,
      };
    },
  );

  app.post(
    '/v1/workers/heartbeat',
    {
      schema: {
        operationId: 'workerHeartbeat',
        description: 'Keep leases alive. A silent worker has its jobs reclaimed (§15.4).',
        body: HeartbeatRequest,
        response: { 204: Type.Null(), 401: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request, reply) => {
      const principal = await workerPrincipal(request);
      const body = request.body as typeof HeartbeatRequest.static;
      await heartbeat(pool, principal, body.worker_id);
      void reply.code(204);
      return null;
    },
  );

  app.post(
    '/v1/workers/jobs/lease',
    {
      schema: {
        operationId: 'leaseJobs',
        description:
          'Lease jobs matching this worker capabilities, within its organization and its ' +
          'sensitivity ceiling (spec §15.2, §15.3).',
        body: LeaseRequest,
        response: { 200: LeaseResponse, 401: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const principal = await workerPrincipal(request);
      const body = request.body as typeof LeaseRequest.static;
      const jobs = await leaseJobs(pool, principal, {
        workerId: body.worker_id,
        capabilities: body.capabilities,
        ...(body.max_jobs !== undefined ? { maxJobs: body.max_jobs } : {}),
        ...(body.lease_seconds !== undefined ? { leaseSeconds: body.lease_seconds } : {}),
      });
      return { jobs };
    },
  );

  /**
   * The bytes a leased job needs (spec §2.5).
   *
   * A recording is too large for a queue payload, so the worker fetches it — with its own
   * bearer token on the request, not a credential embedded in the URL. `resolveJobInput`
   * re-checks the lease here rather than trusting that the URL was issued: the lease may have
   * expired or been reclaimed since, and the queue would have moved on while a pre-signed URL
   * kept working.
   */
  app.get(
    '/v1/workers/jobs/:id/inputs/:name',
    {
      schema: {
        operationId: 'getJobInput',
        description:
          'Stream one input artifact of a job this worker currently holds a lease on. ' +
          'Refused the moment the lease is not held, expired, or belongs to another worker.',
        params: Type.Object({
          id: Type.String({ format: 'uuid' }),
          name: Type.String({ maxLength: 32 }),
        }),
        response: { 401: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request, reply) => {
      const principal = await workerPrincipal(request);
      const { id, name } = request.params as { id: string; name: string };

      const object = await resolveJobInput(pool, principal, id, name);

      void reply
        .header('content-type', object.mediaType)
        .header('content-length', String(object.byteSize))
        // Never cached by anything in between: the URL stays the same across leases while the
        // right to read it does not.
        .header('cache-control', 'no-store');

      return reply.send(await store.read(object.contentHash));
    },
  );

  app.post(
    '/v1/workers/jobs/:id/complete',
    {
      schema: {
        operationId: 'completeJob',
        description:
          'Return a typed result. Validated against the schema for the job type before ' +
          'anything is written; the server decides whether to accept (spec §3.4, §19.3).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: JobCompletion,
        response: { 200: Type.Unknown(), 401: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request) => {
      const principal = await workerPrincipal(request);
      const body = request.body as typeof JobCompletion.static;
      const { id } = request.params as { id: string };
      const result = await completeJob(
        pool,
        principal,
        id,
        {
          output: body.output,
          ...(body.model_id !== undefined ? { modelId: body.model_id } : {}),
          ...(body.prompt_version !== undefined ? { promptVersion: body.prompt_version } : {}),
          ...(body.duration_ms !== undefined ? { durationMs: body.duration_ms } : {}),
          // The model's own confidence (§11.3). Dropped here originally, which left every
          // transcript's `transcript_confidence` null however certain the decoder had been.
          ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
        },
        broadcaster,
      );
      return { accepted: result.accepted };
    },
  );

  app.post(
    '/v1/workers/jobs/:id/fail',
    {
      schema: {
        operationId: 'failJob',
        description: 'Report a failure. Non-retryable failures dead-letter immediately.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: JobFailure,
        response: { 204: Type.Null(), 401: ProblemDetails, 404: ProblemDetails },
      },
    },
    async (request, reply) => {
      const principal = await workerPrincipal(request);
      const body = request.body as typeof JobFailure.static;
      const { id } = request.params as { id: string };
      await failJob(
        pool,
        principal,
        id,
        {
          errorCode: body.error_code,
          message: body.message,
          ...(body.retryable !== undefined ? { retryable: body.retryable } : {}),
        },
        broadcaster,
      );
      void reply.code(204);
      return null;
    },
  );
}
