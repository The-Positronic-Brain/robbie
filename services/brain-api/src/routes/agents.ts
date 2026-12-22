import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  Agent,
  AgentList,
  AgentToken,
  CreateAgentBody,
  ProblemDetails,
  ReplaceAgentTokenBody,
  UpdateAgentBody,
  type AgentSpace,
} from '@robbie-brain/contracts';
import { generateAgentToken, hashSessionToken } from '@robbie-brain/domain';
import { isUser } from '../modules/identity/domain/principal.js';
import { badRequest, forbidden, notFound } from '../platform/problem.js';

/**
 * A person's agents (ADR 0029).
 *
 * As with accounts, authority is checked in the database: the functions of migration 0035 take the
 * caller from the transaction, and answer about that person's agents only.
 */

const problems = {
  400: ProblemDetails,
  401: ProblemDetails,
  403: ProblemDetails,
  404: ProblemDetails,
};

/** Two arrays in one order, for the functions that take the spaces of an agent. */
function spaceArrays(spaces: readonly AgentSpace[]): [string[], string[]] {
  const ids = spaces.map((space) => space.space_id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw badRequest('A space is named more than once.');
  return [ids, spaces.map((space) => space.permission)];
}

function expiry(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (Date.parse(value) <= Date.now()) throw badRequest('`expires_at` has already passed.');
  return value;
}

export async function registerAgentRoutes(
  app: FastifyInstance,
  deps: { pool: Pool },
): Promise<void> {
  const asPerson = <T>(
    request: FastifyRequest,
    work: (client: TenantClient) => Promise<T>,
  ): Promise<T> => {
    const { principal, organizationId } = request.ctx;
    if (!principal || !isUser(principal)) throw forbidden('This endpoint requires a user session.');
    if (!organizationId) throw badRequest('No organization resolved for this request.');
    return withTenantTransaction(
      deps.pool,
      { userId: principal.userId, organizationId, spaceIds: [] },
      work,
    );
  };

  /**
   * The same, for creating or changing one. Not from a paired device: a credential that can make
   * others would outlive its own revocation.
   */
  const asSignedIn: typeof asPerson = (request, work) => {
    if (request.ctx.viaDeviceSession) {
      throw forbidden('A device session cannot manage agents. Use a signed-in browser.');
    }
    return asPerson(request, work);
  };

  const issued = (
    reply: FastifyReply,
    agentId: string,
    token: string,
    expiresAt: string | null,
  ) => {
    void reply.code(201).header('cache-control', 'no-store');
    return { agent_id: agentId, token, expires_at: expiresAt };
  };

  app.get(
    '/v1/agents',
    {
      schema: {
        operationId: 'listAgents',
        description: 'Your own agents and what each can reach now. Nobody sees another person’s.',
        response: { 200: AgentList, ...problems },
      },
    },
    async (request) =>
      asPerson(request, async (client) => {
        const { rows } = await client.query('SELECT * FROM list_agents()');
        return { items: rows, next_cursor: null };
      }),
  );

  app.post(
    '/v1/agents',
    {
      schema: {
        operationId: 'createAgent',
        description:
          'Create an agent that acts for you in the spaces you name, never with more access than ' +
          'you have there. Returns its token, which is shown once. From a signed-in person only, ' +
          'not a device or an agent (ADR 0029).',
        body: CreateAgentBody,
        response: { 201: AgentToken, ...problems },
      },
    },
    async (request, reply) => {
      const body = request.body as CreateAgentBody;
      const spaces = spaceArrays(body.spaces);
      const expiresAt = expiry(body.expires_at);
      const token = generateAgentToken();
      const id = await asSignedIn(request, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          'SELECT create_agent($1, $2, $3, $4::uuid[], $5::text[]) AS id',
          [body.name.trim(), hashSessionToken(token), expiresAt, ...spaces],
        );
        return rows[0]!.id;
      });
      return issued(reply, id, token, expiresAt);
    },
  );

  const AgentParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

  app.patch(
    '/v1/agents/:id',
    {
      schema: {
        operationId: 'updateAgent',
        description:
          'Rename an agent or replace the list of spaces it reaches. Takes effect at its next ' +
          'request; the token stays the same.',
        params: AgentParams,
        body: UpdateAgentBody,
        response: { 200: Agent, ...problems },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = request.body as UpdateAgentBody;
      const spaces = body.spaces ? spaceArrays(body.spaces) : [null, null];
      return asSignedIn(request, async (client) => {
        await client.query('SELECT update_agent($1, $2, $3::uuid[], $4::text[])', [
          id,
          body.name?.trim() ?? null,
          ...spaces,
        ]);
        const { rows } = await client.query('SELECT * FROM list_agents() WHERE id = $1', [id]);
        if (!rows[0]) throw notFound();
        return rows[0];
      });
    },
  );

  app.post(
    '/v1/agents/:id/token',
    {
      schema: {
        operationId: 'replaceAgentToken',
        description:
          'Replace the token of an agent. The old one stops working at once; the new one is ' +
          'shown once, and expires only if `expires_at` says so.',
        params: AgentParams,
        body: ReplaceAgentTokenBody,
        response: { 201: AgentToken, ...problems },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const expiresAt = expiry((request.body as ReplaceAgentTokenBody).expires_at);
      const token = generateAgentToken();
      await asSignedIn(request, (client) =>
        client.query('SELECT replace_agent_token($1, $2, $3)', [
          id,
          hashSessionToken(token),
          expiresAt,
        ]),
      );
      return issued(reply, id, token, expiresAt);
    },
  );

  app.delete(
    '/v1/agents/:id',
    {
      schema: {
        operationId: 'revokeAgent',
        description: 'Revoke an agent for good. What it proposed stays, with its name on it.',
        params: AgentParams,
        response: { 204: Type.Null(), ...problems },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      await asSignedIn(request, (client) => client.query('SELECT revoke_agent($1)', [id]));
      void reply.code(204);
      return null;
    },
  );
}
