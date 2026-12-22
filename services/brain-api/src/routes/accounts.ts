import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  AddSpaceMemberBody,
  ChangePasswordBody,
  CreatePersonBody,
  CreateSpaceBody,
  LocalSession,
  LoginBody,
  ManagedPersonList,
  PersonList,
  ProblemDetails,
  RenameSpaceBody,
  SetSpaceMemberRoleBody,
  SetupBody,
  SetupCode,
  SpaceMemberList,
  Space,
  SpaceRole,
  UpdatePersonBody,
} from '@robbie-brain/contracts';
import { generateSetupCode, hashSetupCode, isLongEnough } from '@robbie-brain/domain';
import type { LocalAccounts } from '../modules/identity/application/local-accounts.js';
import { isUser } from '../modules/identity/domain/principal.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import {
  ProblemError,
  badRequest,
  forbidden,
  rateLimited,
  unauthenticated,
} from '../platform/problem.js';
import { RateLimiter } from '../platform/rate-limit.js';

/**
 * Local accounts, people and shared spaces (ADR 0026).
 *
 * Authority is checked in the database, by functions that take the caller from the transaction
 * and not from an argument (migration 0032). The handlers here choose which function to call,
 * and turn away what the database cannot see: a device session administering people.
 */

/** Long enough to hand over in person or send to somebody who is out. */
const SETUP_CODE_MINUTES = 24 * 60;

const problems = {
  400: ProblemDetails,
  401: ProblemDetails,
  403: ProblemDetails,
  404: ProblemDetails,
  409: ProblemDetails,
};

function requireUser(request: FastifyRequest) {
  const principal = request.ctx.principal;
  if (!principal || !isUser(principal)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { userId: principal.userId, organizationId };
}

function requireLength(password: string): void {
  // The schema counts UTF-16 units; this counts characters.
  if (!isLongEnough(password)) throw badRequest('A password needs at least 12 characters.');
}

function limit(limiter: RateLimiter, key: string): void {
  const retryAfter = limiter.check(key);
  if (retryAfter !== null) throw rateLimited('Too many attempts. Try again later.', retryAfter);
}

/** Attempts on one name, from every address, before the next ones are slowed. */
const SLOW_AFTER = 50;
/** One second for each further ten, up to five. */
export const slowdownMs = (attempts: number): number =>
  attempts <= SLOW_AFTER ? 0 : Math.min(5, Math.ceil((attempts - SLOW_AFTER) / 10)) * 1000;

/** For any response that carries a credential. */
const noStore = (reply: FastifyReply) => void reply.header('cache-control', 'no-store');

/** Outside the authenticated scope: these are how a session comes to exist. */
export async function registerAccountAuthRoutes(
  app: FastifyInstance,
  deps: { accounts: LocalAccounts; broadcaster: Broadcaster },
): Promise<void> {
  const { accounts, broadcaster } = deps;
  const byAddress = new RateLimiter({ limit: 30, windowSeconds: 900 });
  /*
   * Fewer for one name from one address. Never for the name alone: that would let anybody on the
   * network keep its owner from signing in. It counts failures only, so signing in often is free.
   */
  const byNameHere = new RateLimiter({ limit: 10, windowSeconds: 900 });
  /*
   * And the name from everywhere, for a guesser with many addresses. Past this many it is slowed
   * and never refused, before the password is looked at and whether or not the name exists, so
   * the wait says nothing. Its limit is not used, only its count.
   */
  const byNameAnywhere = new RateLimiter({ limit: Infinity, windowSeconds: 900 });

  app.post(
    '/v1/auth/login',
    {
      schema: {
        operationId: 'login',
        description:
          'Sign in with a local account. One answer for a wrong password, an unknown username ' +
          'and a disabled account.',
        body: LoginBody,
        response: {
          200: LocalSession,
          400: ProblemDetails,
          401: ProblemDetails,
          429: ProblemDetails,
          503: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as LoginBody;
      limit(byAddress, request.ip);
      const name = body.username.toLowerCase();
      const here = `${request.ip} ${name}`;
      limit(byNameHere, here);
      byNameAnywhere.check(name);
      const delay = slowdownMs(byNameAnywhere.count(name));
      if (delay > 0) await sleep(delay);
      const session = await accounts.login(body.username, body.password).catch((error: unknown) => {
        // Turned away before the password was checked, so it was not a wrong guess.
        if (error instanceof ProblemError && error.problem.status === 503) {
          byNameHere.refund(here);
          byNameAnywhere.refund(name);
        }
        throw error;
      });
      if (!session) throw unauthenticated('The username or the password is not correct.');
      byNameHere.reset(here);
      byNameAnywhere.refund(name);
      noStore(reply);
      return session;
    },
  );

  app.post(
    '/v1/auth/setup',
    {
      schema: {
        operationId: 'setupAccount',
        description:
          'Set a password with a setup code, and sign in. Ends every other session of that ' +
          'person, unpairs their devices and revokes their agents. The code works once.',
        body: SetupBody,
        response: {
          200: LocalSession,
          400: ProblemDetails,
          401: ProblemDetails,
          429: ProblemDetails,
          503: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as SetupBody;
      // By address only. The request names nobody: the code is what says whose account it is.
      limit(byAddress, request.ip);
      requireLength(body.password);
      const session = await accounts.setup(body.code, body.password);
      if (!session) throw unauthenticated('That setup code is not valid. Ask for a new one.');
      byNameHere.reset(`${request.ip} ${session.user.username}`);
      await broadcaster.recheck(session.user.id);
      noStore(reply);
      return session;
    },
  );
}

export async function registerAccountRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; accounts: LocalAccounts; broadcaster: Broadcaster },
): Promise<void> {
  const { pool, accounts, broadcaster } = deps;
  const passwordAttempts = new RateLimiter({ limit: 10, windowSeconds: 900 });
  /* Each answer says whether a name is taken. Never reset by a success, for the same reason. */
  const usernameAdds = new RateLimiter({ limit: 10, windowSeconds: 900 });

  /** Runs one of 0032's functions as the caller. */
  const asCaller = <T>(
    request: FastifyRequest,
    work: (client: TenantClient, caller: { userId: string; organizationId: string }) => Promise<T>,
  ): Promise<T> => {
    const caller = requireUser(request);
    return withTenantTransaction(pool, { ...caller, spaceIds: [] }, (client) =>
      work(client, caller),
    );
  };

  /**
   * The same, for administering people. Refused from a paired device: a phone is left on tables
   * and lost in taxis, and it should not be able to reset somebody's password from there.
   */
  const asAdministrator: typeof asCaller = (request, work) => {
    if (request.ctx.viaDeviceSession) {
      throw forbidden('A device session cannot administer people. Use a signed-in browser.');
    }
    return asCaller(request, work);
  };

  app.post(
    '/v1/auth/logout',
    {
      schema: {
        operationId: 'logout',
        description: 'End the local session making this request.',
        response: { 204: Type.Null(), 401: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { userId } = requireUser(request);
      const sessionId = request.ctx.localSessionId;
      if (!sessionId) throw forbidden('This request was not made with a local session.');
      await asCaller(request, (client) =>
        client.query('SELECT revoke_local_session($1)', [sessionId]),
      );
      await broadcaster.recheck(userId);
      void reply.code(204);
      return null;
    },
  );

  app.post(
    '/v1/auth/password',
    {
      schema: {
        operationId: 'changePassword',
        description: 'Change your own password. Ends your other sessions and keeps this one.',
        body: ChangePasswordBody,
        response: {
          204: Type.Null(),
          400: ProblemDetails,
          401: ProblemDetails,
          403: ProblemDetails,
          429: ProblemDetails,
          503: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const caller = requireUser(request);
      const body = request.body as ChangePasswordBody;
      // Otherwise a browser left open is somewhere to guess the password from.
      limit(passwordAttempts, caller.userId);
      requireLength(body.new_password);
      const changed = await accounts.changePassword(
        { ...caller, sessionId: request.ctx.localSessionId },
        body.current_password,
        body.new_password,
      );
      // 403 and not 401: the session is fine, and a client that signs out on 401 should not.
      if (!changed) throw forbidden('The current password is not correct.');
      passwordAttempts.reset(caller.userId);
      await broadcaster.recheck(caller.userId);
      void reply.code(204);
      return null;
    },
  );

  // --- People ---------------------------------------------------------------

  app.get(
    '/v1/people',
    {
      schema: {
        operationId: 'listPeople',
        description:
          'You, and the people who share a space with you that is not a personal one. Nobody ' +
          'else, whatever your organization role. Not for guests.',
        response: { 200: PersonList, 401: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request) =>
      asCaller(request, async (client) => {
        const { rows } = await client.query('SELECT * FROM list_people()');
        return { items: rows, next_cursor: null };
      }),
  );

  app.get(
    '/v1/admin/people',
    {
      schema: {
        operationId: 'adminListPeople',
        description:
          'Accounts of the organization, for its owners and admins. Says nothing about the ' +
          'spaces anybody has.',
        response: { 200: ManagedPersonList, 401: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request) =>
      asAdministrator(request, async (client) => {
        const { rows } = await client.query('SELECT * FROM admin_list_people()');
        return { items: rows, next_cursor: null };
      }),
  );

  app.post(
    '/v1/admin/people',
    {
      schema: {
        operationId: 'adminCreatePerson',
        description:
          'Create a person with a personal space of their own. Returns the setup code they ' +
          'choose their password with; it is shown once.',
        body: CreatePersonBody,
        response: { 201: SetupCode, ...problems },
      },
    },
    async (request, reply) => {
      const body = request.body as CreatePersonBody;
      const code = generateSetupCode();
      const person = await asAdministrator(request, async (client) => {
        const { rows } = await client.query<{ user_id: string; expires_at: Date }>(
          'SELECT * FROM admin_create_person($1, $2, $3, $4, $5)',
          [
            body.display_name.trim(),
            body.username,
            body.role ?? 'member',
            hashSetupCode(code),
            SETUP_CODE_MINUTES,
          ],
        );
        return rows[0]!;
      });
      void reply.code(201);
      noStore(reply);
      return { ...person, setup_code: code };
    },
  );

  const PersonParams = Type.Object({ userId: Type.String({ format: 'uuid' }) });

  app.patch(
    '/v1/admin/people/:userId',
    {
      schema: {
        operationId: 'adminUpdatePerson',
        description:
          'Rename a person, change their role in the organization, or disable or enable their ' +
          'account. Disabling ends their access at once.',
        params: PersonParams,
        body: UpdatePersonBody,
        response: { 204: Type.Null(), ...problems },
      },
    },
    async (request, reply) => {
      const { userId } = request.params as { userId: string };
      const body = request.body as UpdatePersonBody;
      await asAdministrator(request, async (client) => {
        if (body.display_name !== undefined) {
          await client.query('SELECT admin_rename_person($1, $2)', [
            userId,
            body.display_name.trim(),
          ]);
        }
        if (body.disabled !== undefined) {
          await client.query('SELECT admin_set_person_disabled($1, $2)', [userId, body.disabled]);
        }
        // Last: an administrator stepping down has the authority for the rest until here.
        if (body.role !== undefined) {
          await client.query('SELECT admin_set_person_role($1, $2)', [userId, body.role]);
        }
      });
      await broadcaster.recheck(userId);
      void reply.code(204);
      return null;
    },
  );

  app.post(
    '/v1/admin/people/:userId/setup-code',
    {
      schema: {
        operationId: 'adminIssueSetupCode',
        description:
          'Replace a forgotten password. The old one keeps working until the code is used.',
        params: PersonParams,
        response: { 201: SetupCode, ...problems },
      },
    },
    async (request, reply) => {
      const { userId } = request.params as { userId: string };
      const code = generateSetupCode();
      const expiresAt = await asAdministrator(request, async (client) => {
        const { rows } = await client.query<{ expires_at: Date }>(
          'SELECT admin_issue_setup_code($1, $2, $3) AS expires_at',
          [userId, hashSetupCode(code), SETUP_CODE_MINUTES],
        );
        return rows[0]!.expires_at;
      });
      void reply.code(201);
      noStore(reply);
      return { user_id: userId, setup_code: code, expires_at: expiresAt };
    },
  );

  // --- Spaces ---------------------------------------------------------------

  const SpaceParams = Type.Object({ spaceId: Type.String({ format: 'uuid' }) });
  const MemberParams = Type.Object({
    spaceId: Type.String({ format: 'uuid' }),
    userId: Type.String({ format: 'uuid' }),
  });
  const SpaceWithRole = Type.Composite([Space, Type.Object({ role: SpaceRole })]);

  const readSpace = async (
    client: TenantClient,
    caller: ReturnType<typeof requireUser>,
    id: string,
  ) =>
    (
      await client.query('SELECT * FROM list_user_spaces($1, $2) WHERE id = $3', [
        caller.userId,
        caller.organizationId,
        id,
      ])
    ).rows[0];

  app.post(
    '/v1/spaces',
    {
      schema: {
        operationId: 'createSpace',
        description: 'Create a shared space and become its owner. Not for guests.',
        body: CreateSpaceBody,
        response: { 201: SpaceWithRole, ...problems },
      },
    },
    async (request, reply) => {
      const body = request.body as CreateSpaceBody;
      const space = await asCaller(request, async (client, caller) => {
        const { rows } = await client.query<{ id: string }>('SELECT create_space($1, $2) AS id', [
          body.name.trim(),
          body.kind,
        ]);
        return readSpace(client, caller, rows[0]!.id);
      });
      void reply.code(201);
      return space;
    },
  );

  app.patch(
    '/v1/spaces/:spaceId',
    {
      schema: {
        operationId: 'renameSpace',
        description: 'Rename a space. For its owners.',
        params: SpaceParams,
        body: RenameSpaceBody,
        response: { 200: SpaceWithRole, ...problems },
      },
    },
    async (request) => {
      const { spaceId } = request.params as { spaceId: string };
      const body = request.body as RenameSpaceBody;
      return asCaller(request, async (client, caller) => {
        await client.query('SELECT rename_space($1, $2)', [spaceId, body.name.trim()]);
        return readSpace(client, caller, spaceId);
      });
    },
  );

  app.get(
    '/v1/spaces/:spaceId/members',
    {
      schema: {
        operationId: 'listSpaceMembers',
        description: 'Who else is in a space. For anybody who is.',
        params: SpaceParams,
        response: { 200: SpaceMemberList, ...problems },
      },
    },
    async (request) => {
      const { spaceId } = request.params as { spaceId: string };
      return asCaller(request, async (client) => {
        const { rows } = await client.query('SELECT * FROM list_space_members($1)', [spaceId]);
        return { items: rows, next_cursor: null };
      });
    },
  );

  app.post(
    '/v1/spaces/:spaceId/members',
    {
      schema: {
        operationId: 'addSpaceMember',
        description:
          'Add a person to a shared space. For its owners. They see everything already in it. ' +
          'Name them by `user_id` if you already share a space with them, and otherwise by ' +
          'their exact `username`; exactly one of the two. One 404 for anybody you cannot add. ' +
          'Attempts by username are limited.',
        params: SpaceParams,
        body: AddSpaceMemberBody,
        response: { 204: Type.Null(), ...problems, 429: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { spaceId } = request.params as { spaceId: string };
      const body = request.body as AddSpaceMemberBody;
      await asCaller(request, (client, caller) => {
        if (body.username === undefined) {
          return client.query('SELECT add_space_member($1, $2, $3)', [
            spaceId,
            body.user_id,
            body.role,
          ]);
        }
        limit(usernameAdds, caller.userId);
        return client.query('SELECT add_space_member_by_username($1, $2, $3)', [
          spaceId,
          body.username.trim().toLowerCase(),
          body.role,
        ]);
      });
      void reply.code(204);
      return null;
    },
  );

  app.patch(
    '/v1/spaces/:spaceId/members/:userId',
    {
      schema: {
        operationId: 'setSpaceMemberRole',
        description: 'Change what a member may do in a space. For its owners.',
        params: MemberParams,
        body: SetSpaceMemberRoleBody,
        response: { 204: Type.Null(), ...problems },
      },
    },
    async (request, reply) => {
      const { spaceId, userId } = request.params as { spaceId: string; userId: string };
      const body = request.body as SetSpaceMemberRoleBody;
      await asCaller(request, (client) =>
        client.query('SELECT set_space_member_role($1, $2, $3)', [spaceId, userId, body.role]),
      );
      void reply.code(204);
      return null;
    },
  );

  app.delete(
    '/v1/spaces/:spaceId/members/:userId',
    {
      schema: {
        operationId: 'removeSpaceMember',
        description: 'Remove a member from a space, at once. For its owners.',
        params: MemberParams,
        response: { 204: Type.Null(), ...problems },
      },
    },
    async (request, reply) => {
      const { spaceId, userId } = request.params as { spaceId: string; userId: string };
      await asCaller(request, (client) =>
        client.query('SELECT remove_space_member($1, $2)', [spaceId, userId]),
      );
      await broadcaster.recheck(userId);
      void reply.code(204);
      return null;
    },
  );

  app.post(
    '/v1/spaces/:spaceId/leave',
    {
      schema: {
        operationId: 'leaveSpace',
        description: 'Leave a shared space. Its last owner has to name another one first.',
        params: SpaceParams,
        response: { 204: Type.Null(), ...problems },
      },
    },
    async (request, reply) => {
      const { userId } = requireUser(request);
      const { spaceId } = request.params as { spaceId: string };
      await asCaller(request, (client) => client.query('SELECT leave_space($1)', [spaceId]));
      await broadcaster.recheck(userId);
      void reply.code(204);
      return null;
    },
  );
}
