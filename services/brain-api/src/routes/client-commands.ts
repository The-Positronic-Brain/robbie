import type { FastifyInstance } from 'fastify';
import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import {
  ClientCommandBatch,
  ClientCommandBatchResult,
  DeclaredSourceType,
  ExpectedDecisionVersion,
  MAX_MISSION_ENTITIES,
  MissionState,
  ProblemDetails,
  ProblemType,
  Sensitivity,
  Timestamp,
  Uuid,
} from '@robbie-brain/contracts';
import {
  executeCommand,
  type CommandHandler,
  type CommandInput,
  type CommandOutput,
} from '../modules/journal/application/command-bus.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import { ProblemError, badRequest, forbidden } from '../platform/problem.js';
import { isUser } from '../modules/identity/domain/principal.js';
import { createCaptureHandler } from '../modules/evidence/application/create-capture.js';
import { correctTranscriptHandler } from '../modules/evidence/application/correct-transcript.js';
import {
  acceptClaimHandler,
  correctClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../modules/cognition/application/handlers.js';
import {
  answerOpenLoopHandler,
  createMissionHandler,
  dismissProposedAnswerHandler,
  transitionMissionHandler,
} from '../modules/missions/application/handlers.js';
import {
  dismissNoteHandler,
  linkNoteHandler,
  setMissionEntitiesHandler,
  unlinkNoteHandler,
} from '../modules/missions/application/note-handlers.js';

/**
 * `POST /v1/client-commands/batch` — draining a client's offline outbox (spec §17.2, §17.3).
 *
 * The counterpart to resumable uploads. Uploads carry bytes that could not be sent; this
 * carries decisions that could not be sent — a note typed on a train, a transcript corrected in
 * a basement, a line cited where there was no signal. §17.3 requires a client to "crear
 * comandos pendientes" while the server is unreachable, and until this existed they had
 * nowhere to go: the only offline-capable write in the system was the one that happened to
 * carry a file.
 *
 * Nothing here is a new way to change state. Every command goes through the same
 * `executeCommand` twelve steps (§10.2) as its single-command endpoint, with the same handler,
 * the same RLS scope and the same idempotency key. What this endpoint adds is a way to present
 * many of them at once, in order, and to be told individually how each one went.
 */

interface Deps {
  pool: Pool;
  broadcaster: Broadcaster;
}

/**
 * What a queued command may ask for.
 *
 * An allowlist, and deliberately shorter than the set of handlers that exist. A generic bridge
 * from a wire string to any handler in the process is a way to reach code that was never
 * written to be replayed hours later by a client holding stale state — and it would mean every
 * future handler is exposed here by default rather than by decision.
 *
 * The list is what §17.3 names — capture text, and decisions made while disconnected — plus the
 * two writes the mobile clients gained with transcript correction. Adding one is a schema and
 * a mapper; the point is that it is a choice.
 */
interface Registered {
  payload: TSchema;
  run: (
    pool: Pool,
    base: Omit<CommandInput<unknown>, 'payload'>,
    wire: Record<string, unknown>,
  ) => Promise<CommandOutput<unknown>>;
}

/**
 * One entry: a payload schema, the mapping from the wire shape to the handler's input, and the
 * handler.
 *
 * A function rather than an object literal so each entry keeps its own payload type. Storing
 * handlers of eight different payload types in one map otherwise erases them to `unknown` and
 * needs a cast at the call site — which is exactly where a mismatched mapper would stop being
 * a compile error and start being a runtime one.
 */
function command<P>(
  payload: TSchema,
  /** Wire shape (snake_case, as the single-command endpoint takes it) → handler input. */
  toInput: (wire: Record<string, unknown>) => P,
  handler: CommandHandler<P, unknown>,
): Registered {
  return {
    payload,
    run: (pool, base, wire) => executeCommand(pool, { ...base, payload: toInput(wire) }, handler),
  };
}

const Support = Type.Array(
  Type.Object({
    evidence_id: Type.Optional(Uuid),
    segment_id: Type.Optional(Uuid),
    excerpt: Type.Optional(Type.String()),
    support_type: Type.Optional(Type.Union([Type.Literal('supports'), Type.Literal('refutes')])),
  }),
);

const toSupport = (raw: unknown) =>
  (
    raw as { evidence_id?: string; segment_id?: string; excerpt?: string; support_type?: string }[]
  ).map((s) => ({
    ...(s.evidence_id !== undefined ? { evidenceId: s.evidence_id } : {}),
    ...(s.segment_id !== undefined ? { segmentId: s.segment_id } : {}),
    ...(s.excerpt !== undefined ? { excerpt: s.excerpt } : {}),
    ...(s.support_type !== undefined
      ? { supportType: s.support_type as 'supports' | 'refutes' }
      : {}),
  }));

const MissionNote = Type.Object({
  mission_id: Uuid,
  evidence_id: Uuid,
  expected_decision_version: Type.Optional(ExpectedDecisionVersion),
});
const toMissionNote = (p: Record<string, unknown>) => ({
  missionId: p.mission_id as string,
  evidenceId: p.evidence_id as string,
  ...(p.expected_decision_version !== undefined
    ? { expectedDecisionVersion: p.expected_decision_version as number }
    : {}),
});

const REGISTRY: Record<string, Registered> = {
  /** §17.3 — "capturar texto". The one every client needs and none had. */
  'capture.create': command(
    Type.Object({
      kind: Type.Literal('text'),
      text: Type.String({ minLength: 1 }),
      title: Type.Optional(Type.String({ maxLength: 500 })),
      media_type: Type.Optional(
        Type.Union([Type.Literal('text/plain'), Type.Literal('text/markdown')]),
      ),
      source_type: Type.Optional(DeclaredSourceType),
      sensitivity: Type.Optional(Sensitivity),
      occurred_at: Type.Optional(Timestamp),
      mission_id: Type.Optional(Uuid),
      metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }),
    (p) => ({
      kind: 'text' as const,
      text: p.text as string,
      ...(p.title !== undefined ? { title: p.title as string } : {}),
      ...(p.media_type !== undefined
        ? { mediaType: p.media_type as 'text/plain' | 'text/markdown' }
        : {}),
      ...(p.source_type !== undefined ? { sourceType: p.source_type as DeclaredSourceType } : {}),
      ...(p.sensitivity !== undefined
        ? { sensitivity: p.sensitivity as 'public' | 'internal' | 'confidential' | 'secret' }
        : {}),
      ...(p.occurred_at !== undefined ? { occurredAt: p.occurred_at as string } : {}),
      ...(p.mission_id !== undefined ? { missionId: p.mission_id as string } : {}),
      ...(p.metadata !== undefined ? { metadata: p.metadata as Record<string, unknown> } : {}),
    }),
    createCaptureHandler,
  ),

  'claim.propose': command(
    Type.Object({
      statement: Type.String({ minLength: 1 }),
      claim_type: Type.Optional(Type.String()),
      mission_id: Type.Optional(Uuid),
      confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      sensitivity: Type.Optional(Sensitivity),
      support: Type.Optional(Support),
      depends_on: Type.Optional(Type.Array(Uuid)),
    }),
    (p) => ({
      statement: p.statement as string,
      ...(p.claim_type !== undefined ? { claimType: p.claim_type as string } : {}),
      ...(p.mission_id !== undefined ? { missionId: p.mission_id as string } : {}),
      ...(p.confidence !== undefined ? { confidence: p.confidence as number } : {}),
      ...(p.sensitivity !== undefined ? { sensitivity: p.sensitivity as string } : {}),
      ...(p.support !== undefined ? { support: toSupport(p.support) } : {}),
      ...(p.depends_on !== undefined ? { dependsOn: p.depends_on as string[] } : {}),
    }),
    proposeClaimHandler,
  ),

  /**
   * Accepting, retracting and correcting a claim, decided while disconnected.
   *
   * These are the "claim decisions" half of §17.3, and they are safe to replay because each one
   * names the claim it acts on and the handler re-reads that claim's current state. A decision
   * taken against a claim that has since been superseded fails on arrival rather than
   * overwriting the newer one — the honest outcome, and the client is told which.
   *
   * An accept decided before the claim's note was corrected is refused with 409 unless the
   * envelope's `expected_version` is the claim's version now (ADR 0028). A client that has never
   * sent one is refused too: nothing in its command says which wording the person saw.
   */
  'claim.accept': command(
    Type.Object({
      claim_id: Uuid,
      user_assertion: Type.Optional(Type.Boolean()),
      note: Type.Optional(Type.String()),
      replaces_claim_id: Type.Optional(Uuid),
    }),
    (p) => ({
      claimId: p.claim_id as string,
      ...(p.replaces_claim_id !== undefined
        ? { replacesClaimId: p.replaces_claim_id as string }
        : {}),
      ...(p.user_assertion !== undefined ? { userAssertion: p.user_assertion as boolean } : {}),
      ...(p.note !== undefined ? { note: p.note as string } : {}),
    }),
    acceptClaimHandler,
  ),

  'claim.retract': command(
    Type.Object({ claim_id: Uuid, reason: Type.String({ minLength: 1 }) }),
    (p) => ({ claimId: p.claim_id as string, reason: p.reason as string }),
    retractClaimHandler,
  ),

  'claim.correct': command(
    Type.Object({
      claim_id: Uuid,
      statement: Type.String({ minLength: 1 }),
      reason: Type.String({ minLength: 1 }),
      confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      support: Type.Optional(Support),
    }),
    (p) => ({
      claimId: p.claim_id as string,
      statement: p.statement as string,
      reason: p.reason as string,
      ...(p.confidence !== undefined ? { confidence: p.confidence as number } : {}),
      ...(p.support !== undefined ? { support: toSupport(p.support) } : {}),
    }),
    correctClaimHandler,
  ),

  'open_loop.answer': command(
    Type.Object({ open_loop_id: Uuid, answer: Type.String({ minLength: 1 }) }),
    (p) => ({ openLoopId: p.open_loop_id as string, answer: p.answer as string }),
    answerOpenLoopHandler,
  ),

  'open_loop.dismiss_answer': command(
    Type.Object({ open_loop_id: Uuid }),
    (p) => ({ openLoopId: p.open_loop_id as string }),
    dismissProposedAnswerHandler,
  ),

  /**
   * Missions, so a phone can start and move work without a signal.
   *
   * These run the same `createMissionHandler` / `transitionMissionHandler` as the single-command
   * routes, so every rule stays where it was written: ADR 0023 (only a person closes or reopens a
   * mission; the batch only ever acts as a user session, so the actor is that person and an agent
   * cannot reach this path at all), the state machine, the reason requirement, and
   * `expected_version`, which `executeCommand` checks and which surfaces per item as a 409.
   * `mission.transition` must carry it (checked before dispatch); `mission.create` reports the
   * new mission's `version` in its result.
   */
  'mission.create': command(
    Type.Object({
      title: Type.String({ minLength: 1, maxLength: 300 }),
      objective: Type.String({ minLength: 1 }),
      definition_of_done: Type.Optional(Type.String()),
      intent_id: Type.Optional(Uuid),
      priority: Type.Optional(Type.Integer()),
      due_at: Type.Optional(Timestamp),
      sensitivity: Type.Optional(Sensitivity),
    }),
    (p) => ({
      title: p.title as string,
      objective: p.objective as string,
      ...(p.definition_of_done !== undefined
        ? { definitionOfDone: p.definition_of_done as string }
        : {}),
      ...(p.intent_id !== undefined ? { intentId: p.intent_id as string } : {}),
      ...(p.priority !== undefined ? { priority: p.priority as number } : {}),
      ...(p.due_at !== undefined ? { dueAt: p.due_at as string } : {}),
      ...(p.sensitivity !== undefined ? { sensitivity: p.sensitivity as string } : {}),
    }),
    createMissionHandler,
  ),

  'mission.transition': command(
    Type.Object({
      mission_id: Uuid,
      to_state: MissionState,
      reason: Type.Optional(Type.String()),
    }),
    (p) => ({
      missionId: p.mission_id as string,
      toState: p.to_state as MissionState,
      ...(p.reason !== undefined ? { reason: p.reason as string } : {}),
    }),
    transitionMissionHandler,
  ),

  /**
   * Which notes belong to a mission, and what it is about (ADR 0027).
   *
   * Each says how things should be rather than what to change, so none needs an
   * `expected_version` and arriving twice does no harm. Arriving after somebody decided
   * otherwise is a 409: the payload names the decision the person saw, or else `issued_at` is
   * compared with it. They do not touch the mission's version either: a transition queued behind
   * them still names the right one.
   */
  'mission.link_note': command(MissionNote, toMissionNote, linkNoteHandler),
  'mission.unlink_note': command(MissionNote, toMissionNote, unlinkNoteHandler),
  'mission.dismiss_note': command(MissionNote, toMissionNote, dismissNoteHandler),
  'mission.set_entities': command(
    Type.Object({
      mission_id: Uuid,
      entity_ids: Type.Array(Uuid, { maxItems: MAX_MISSION_ENTITIES }),
    }),
    (p) => ({ missionId: p.mission_id as string, entityIds: p.entity_ids as string[] }),
    setMissionEntitiesHandler,
  ),

  /**
   * Correcting a transcript (§3.9).
   *
   * Queueable because the segment ids it names are stable: a transcript a person has corrected
   * refuses a later model transcript, so the lines this command addresses cannot be rebuilt
   * underneath it while the phone is in a tunnel. Were that not true, a queued correction would
   * be an opinion about text that no longer exists.
   */
  'transcript.correct': command(
    Type.Object({
      evidence_id: Uuid,
      segments: Type.Array(
        Type.Object({
          id: Uuid,
          content: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })),
          speaker: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
        }),
        { minItems: 1, maxItems: 500 },
      ),
    }),
    (p) => ({
      evidenceId: p.evidence_id as string,
      segments: (p.segments as { id: string; content?: string; speaker?: string | null }[]).map(
        (segment) => ({
          id: segment.id,
          ...(segment.content !== undefined ? { content: segment.content } : {}),
          ...(segment.speaker !== undefined ? { speaker: segment.speaker } : {}),
        }),
      ),
    }),
    correctTranscriptHandler,
  ),
};

/**
 * Whether sending this again could ever work.
 *
 * The same rule the mobile outbox already applies to uploads, stated once on the side that
 * knows: a 4xx is the server's considered answer and repeating it only drains a battery; a 5xx
 * means the server failed to answer, which is a different thing entirely.
 */
const isRetryable = (status: number) =>
  status >= 500 || status === 408 || status === 429 || status === 0;

export async function registerClientCommandRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  const { pool, broadcaster } = deps;

  app.post(
    '/v1/client-commands/batch',
    {
      schema: {
        operationId: 'submitClientCommands',
        description:
          'Drain a client offline outbox (spec §17.2, §17.3). Commands are applied in order ' +
          'and reported individually — one refusal does not hold up the rest. Each payload is ' +
          'the body of the matching single-command endpoint without its envelope fields. ' +
          'Allowed command_type values: ' +
          Object.keys(REGISTRY).sort().join(', ') +
          '.',
        body: ClientCommandBatch,
        response: {
          200: ClientCommandBatchResult,
          400: ProblemDetails,
          403: ProblemDetails,
        },
      },
    },
    async (request) => {
      const principal = request.ctx.principal;
      if (!principal || !isUser(principal)) {
        // §3.4 — an agent proposing a claim does so through its own endpoint, synchronously,
        // as itself. An outbox belongs to a device somebody carries.
        throw forbidden('Draining an outbox requires a user session.');
      }
      const organizationId = request.ctx.organizationId;
      if (!organizationId) throw badRequest('No organization resolved for this request.');

      const body = request.body as typeof ClientCommandBatch.static;

      // One id twice in one batch is a client bug, and the second would return the first's
      // result as a replay — which looks like success and is not.
      const ids = body.commands.map((command) => command.client_command_id);
      if (new Set(ids).size !== ids.length) {
        throw badRequest('The same client_command_id appears twice in one batch.');
      }

      /**
       * Which of the named spaces this caller may actually write to.
       *
       * Checked here rather than left to RLS, even though RLS would also refuse. A policy
       * violation surfaces as a raw database error, which this route can only report as an
       * unexpected failure — telling a client its command is worth retrying when it never
       * will be, and filling the log with errors that are not bugs. Asked once per batch over
       * the distinct spaces, not once per command.
       *
       * Both helpers are SECURITY DEFINER and scoped to the request's organization, so a space
       * in another tenant simply does not come back — §8.4, indistinguishable from one that was
       * never created.
       */
      const named = [...new Set(body.commands.map((c) => c.space_id))];
      const writable = await withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `SELECT s.id FROM list_user_spaces($1, $2) s
            WHERE s.id = ANY($3::uuid[])
              AND has_space_permission($1, s.id, 'write')`,
          [principal.userId, organizationId, named],
        );
        return new Set(rows.map((row) => row.id));
      });

      const actor = {
        type: 'user' as const,
        id: principal.userId,
        deviceId: principal.deviceId,
      };

      const results: typeof ClientCommandBatchResult.static.results = [];
      let accepted = 0;
      let replayed = 0;
      let rejected = 0;

      const reject = (clientCommandId: string, problem: ProblemDetails) => {
        rejected += 1;
        results.push({
          client_command_id: clientCommandId,
          status: 'rejected',
          command_id: null,
          result: null,
          problem,
          retryable: isRetryable(problem.status),
        });
      };

      /**
       * In order, one transaction each.
       *
       * Sequential rather than concurrent, because queued commands depend on each other:
       * proposing a claim and then accepting it is two commands and the second is meaningless
       * first. And one transaction each rather than one around the batch, because a phone that
       * has been offline for a week has to make progress — a single refusal must not hold the
       * other nineteen hostage.
       */
      for (const envelope of body.commands) {
        if (!writable.has(envelope.space_id)) {
          reject(envelope.client_command_id, {
            type: ProblemType.NOT_FOUND,
            title: 'Not Found',
            status: 404,
            detail: 'No such space, or it cannot be written to.',
          });
          continue;
        }

        const registered = REGISTRY[envelope.command_type];
        if (!registered) {
          reject(envelope.client_command_id, {
            type: ProblemType.VALIDATION,
            title: 'Bad Request',
            status: 400,
            detail:
              `'${envelope.command_type}' cannot be queued. Allowed: ` +
              `${Object.keys(REGISTRY).sort().join(', ')}.`,
          });
          continue;
        }

        /**
         * A queued mission move must say which version of the mission it was decided against.
         *
         * Without it a `done` that sat in an outbox for a week would close a mission that other
         * people have changed since, and closing is a person's decision about what they saw.
         * The create result carries `version` so an offline client can chain a transition.
         */
        if (
          envelope.command_type === 'mission.transition' &&
          envelope.expected_version === undefined
        ) {
          reject(envelope.client_command_id, {
            type: ProblemType.VALIDATION,
            title: 'Bad Request',
            status: 400,
            detail:
              'mission.transition in the batch requires expected_version: the mission version ' +
              'the client last saw (the `version` of mission.create, or of the snapshot).',
          });
          continue;
        }

        /**
         * The digest the envelope has always carried and nothing has ever checked (§10.4).
         *
         * This is the one place it is worth something: a payload that sat in a client database
         * for a week and came back altered is otherwise indistinguishable from one the person
         * meant. Canonical JSON — keys sorted recursively, no incidental whitespace — so the
         * check does not depend on how a client's serializer happened to order fields.
         */
        if (hashPayload(envelope.payload) !== envelope.payload_hash) {
          reject(envelope.client_command_id, {
            type: ProblemType.VALIDATION,
            title: 'Bad Request',
            status: 400,
            detail:
              'payload_hash does not match the payload. The digest is SHA-256 over canonical ' +
              'JSON: object keys sorted recursively, no whitespace between tokens.',
          });
          continue;
        }

        if (!Value.Check(registered.payload, envelope.payload)) {
          const [first] = [...Value.Errors(registered.payload, envelope.payload)];
          reject(envelope.client_command_id, {
            type: ProblemType.VALIDATION,
            title: 'Bad Request',
            status: 400,
            detail: first
              ? `${first.path || '/'} ${first.message}`
              : `The payload does not match the shape of ${envelope.command_type}.`,
          });
          continue;
        }

        try {
          const output = await registered.run(
            pool,
            {
              clientCommandId: envelope.client_command_id,
              commandType: envelope.command_type,
              organizationId,
              /**
               * The space the client says the command belongs to, not one resolved from the
               * object it names.
               *
               * Safe because it is a scope, not a permission: `executeCommand` opens the tenant
               * transaction on this space, RLS refuses it outright if the caller cannot write
               * there, and a handler looking up an object that lives somewhere else then finds
               * nothing. A wrong space is a 404 for that command, never a write into it.
               */
              spaceId: envelope.space_id,
              actor,
              issuedAt: new Date(envelope.issued_at),
              ...(envelope.expected_version !== undefined
                ? { expectedVersion: envelope.expected_version }
                : {}),
              requestId: request.ctx.requestId,
              traceId: request.ctx.traceId,
            },
            envelope.payload as Record<string, unknown>,
          );

          if (output.status === 'accepted') accepted += 1;
          else replayed += 1;

          results.push({
            client_command_id: envelope.client_command_id,
            status: output.status,
            command_id: output.commandId,
            // The mission's version after creation, so a queued transition can name it.
            result:
              envelope.command_type === 'mission.create' &&
              output.result !== null &&
              typeof output.result === 'object'
                ? { ...output.result, version: output.aggregateVersion }
                : output.result,
            problem: null,
            retryable: false,
          });

          // §10.2 step 12 — after each commit, never batched to the end. A subscriber watching
          // a mission should see the queue drain into it, not receive twenty changes at once
          // after the last one lands.
          for (const change of output.published) {
            broadcaster.publish(organizationId, {
              sequence: change.sequence,
              eventType: change.eventType,
              spaceId: change.spaceId,
              payload: change.payload,
            });
          }
        } catch (error) {
          if (error instanceof ProblemError) {
            reject(envelope.client_command_id, error.problem);
            continue;
          }
          // A bug, not a refusal. The client is told to retry because the server failed to
          // answer rather than declining — and the reason goes to the log, never to the
          // response, where it could describe rows the caller may not see (§8.4, §24).
          request.log.error(
            { err: error, command_type: envelope.command_type },
            'a queued command failed unexpectedly',
          );
          reject(envelope.client_command_id, {
            // What the global error handler sends for an unexpected failure. RFC 9457's
            // "no further semantics", and one shape for one meaning.
            type: 'about:blank',
            title: 'Internal Server Error',
            status: 500,
            detail: 'The command could not be applied. It is safe to send again.',
          });
        }
      }

      // 200 even when every command was refused: the batch itself was understood and answered.
      // A 4xx here would tell a client to retry the whole queue, including the commands the
      // server has already told it to give up on.
      return { results, accepted, replayed, rejected };
    },
  );
}
