import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import { forbidden, idempotencyMismatch, notFound } from '../../../platform/problem.js';
import { ProblemError } from '../../../platform/problem.js';
import { ProblemType } from '@robbie-brain/contracts';

/**
 * The command bus — one implementation of the §10.2 write transaction, reused by every
 * mutation the system will ever have.
 *
 * Spec §10.2 lists twelve steps. Steps 3–11 happen here, in a single database transaction:
 *
 *    3. validate idempotency key      8. update state tables (handler)
 *    4. load aggregate version        9. create outbox jobs
 *    5. check permissions/preconds   10. write audit entry
 *    6. insert command               11. commit
 *    7. insert events                12. publish (after commit, by the caller)
 *
 * The reason this is one function rather than a pattern each handler follows: the invariant
 * "every write produces a command, an event, and an audit entry, atomically" is only true if
 * it is impossible to write a handler that skips a step. A handler here cannot — it receives
 * an already-open transaction and returns events to append.
 *
 * Publication (step 12) is deliberately outside: a WebSocket broadcast inside the transaction
 * would let subscribers observe a change that a later rollback erases.
 */

export interface CommandActor {
  type: 'user' | 'service_principal' | 'system';
  id: string | null;
  deviceId?: string | null;
}

export interface CommandInput<P = unknown> {
  clientCommandId: string;
  commandType: string;
  organizationId: string;
  spaceId: string;
  actor: CommandActor;
  payload: P;
  issuedAt?: Date;
  expectedVersion?: number;
  /**
   * The id comes from a compute job and the payload names it. A job whose lease expired goes to
   * whichever worker is free, so its retry may carry another worker's id. Never set for a request.
   */
  ofJob?: boolean;
  /** The command erases a note, so nothing else runs in its space meanwhile (ADR 0031). */
  erases?: boolean;
  /** A second space the command changes, held like the first (ADR 0032). */
  alsoSpaceId?: string;
  requestId?: string;
  traceId?: string;
}

/**
 * Something else the same command changed, with a history of its own.
 *
 * Correcting a transcript changes the claims made from it. Each claim's journal has to say so,
 * and its version has to move, or a decision aimed at what the claim said before would still
 * apply.
 */
export interface RelatedChange {
  aggregateType: string;
  aggregateId: string;
  /** `missionId` on one event overrides the change's, as in an outcome. */
  events: { type: string; payload: unknown; missionId?: string }[];
  audit?: { action: string; detail?: unknown };
  missionId?: string;
}

/** What a handler returns: the state it changed, plus the events and jobs that describe it. */
export interface HandlerOutcome<R = unknown> {
  aggregateType: string;
  aggregateId: string;
  /** `missionId` on one event overrides the outcome's, for a change that touches several. */
  events: { type: string; payload: unknown; missionId?: string }[];
  jobs?: { type: string; payload: unknown }[];
  audit: { action: string; resourceType: string; resourceId: string | null; detail?: unknown };
  result: R;
  /**
   * The mission this change belongs to, when there is one. Stamped onto every event the
   * command produced so the timeline (§9.5 F08) is one indexed scan of the journal rather
   * than a union across eight tables. A decision, an open loop and a retraction all land on
   * the same timeline precisely because they carry the same mission_id.
   */
  missionId?: string;
  /**
   * Other aggregates this command changed. The handler must hold each one's row lock already:
   * their versions move here, in the order given.
   */
  related?: RelatedChange[];
}

export interface CommandHandler<P = unknown, R = unknown> {
  (client: TenantClient, input: CommandInput<P>): Promise<HandlerOutcome<R>>;
}

export interface CommandOutput<R = unknown> {
  commandId: string;
  clientCommandId: string;
  status: 'accepted' | 'replayed';
  aggregateId: string;
  aggregateVersion: number;
  eventIds: string[];
  /** Populated for accepted commands; empty on replay, where nothing new was published. */
  published: { sequence: string; eventType: string; spaceId: string; payload: unknown }[];
  result: R;
}

export async function executeCommand<P, R>(
  pool: Pool,
  input: CommandInput<P>,
  handler: CommandHandler<P, R>,
): Promise<CommandOutput<R>> {
  const payloadHash = hashPayload(input.payload);
  const issuedAt = input.issuedAt ?? new Date();

  return withTenantTransaction(
    pool,
    {
      userId: input.actor.type === 'user' ? input.actor.id : null,
      organizationId: input.organizationId,
      spaceIds: [input.spaceId, ...(input.alsoSpaceId ? [input.alsoSpaceId] : [])],
      servicePrincipalId: input.actor.type === 'service_principal' ? input.actor.id : null,
      ...(input.erases ? { erases: true } : {}),
    },
    async (client) => {
      // Step 5, first half — may the caller write here at all. RLS refuses it anyway, but as a
      // database error after the work is done, which reads as our fault and makes an offline
      // queue retry it for ever. A space the caller cannot see is a 404 like one that does not
      // exist; one they can read, they already know about.
      const access = await client.query<{ read: boolean; write: boolean }>(
        `SELECT app_can_access_space($1, 'read') AS read,
                app_can_access_space($1, 'write') AS write`,
        [input.spaceId],
      );
      if (!access.rows[0]?.read) throw notFound();
      if (!access.rows[0].write) throw forbidden('You can read this space but not write in it.');

      // Step 3 — idempotency. Before any work, so a replay costs one indexed lookup. Keyed by
      // space as well: an id somebody else used in a space this caller cannot see is not a
      // replay, and saying so would reveal it.
      const replay = await client.query<{
        command_id: string;
        payload_hash: string;
        result: CommandOutput<R>;
        command_type: string | null;
        actor_type: CommandActor['type'] | null;
        actor_id: string | null;
      }>(
        `SELECT k.command_id, k.payload_hash, k.result, c.command_type, c.actor_type, c.actor_id
           FROM idempotency_keys k LEFT JOIN commands c ON c.id = k.command_id
          WHERE k.organization_id = $1 AND k.space_id = $2 AND k.client_command_id = $3`,
        [input.organizationId, input.spaceId, input.clientCommandId],
      );

      const previous = replay.rows[0];
      if (previous) {
        // Same id, different content is a client bug, and silently returning the old result
        // would hide it. Spec §19.1 lists "acción repetida por retry" as a threat: the danger
        // is not the replay, it is a replay that was actually a different intent.
        if (previous.payload_hash !== payloadHash) throw idempotencyMismatch();
        if (previous.command_type !== input.commandType) throw idempotencyMismatch();
        // Nor is it a retry when somebody else did it: the answer would give them a result that is
        // not theirs, and say that something was done that was not (ADR 0029). The exception is a
        // job's, between machines; the equal payload names the job, which the API lets no agent do.
        const same =
          previous.actor_type === input.actor.type &&
          (previous.actor_id === input.actor.id ||
            (input.ofJob === true && previous.actor_type === 'service_principal'));
        if (!same) throw idempotencyMismatch();
        return { ...previous.result, status: 'replayed' as const, published: [] };
      }

      // Step 4/5 — optimistic concurrency (§10.3). Append-only captures omit expectedVersion
      // because they cannot conflict; interactive updates must present one.
      const aggregateHint = await handler(client, input);

      const nextVersion = async (aggregateType: string, aggregateId: string): Promise<number> => {
        const { rows } = await client.query<{ version: number }>(
          `INSERT INTO aggregate_versions (organization_id, space_id, aggregate_type, aggregate_id,
                                           version)
           VALUES ($1, $2, $3, $4, 1)
           ON CONFLICT (aggregate_type, aggregate_id)
           DO UPDATE SET version = aggregate_versions.version + 1, updated_at = now()
           RETURNING version`,
          [input.organizationId, input.spaceId, aggregateType, aggregateId],
        );
        return rows[0]?.version ?? 1;
      };
      const version = await nextVersion(aggregateHint.aggregateType, aggregateHint.aggregateId);

      if (input.expectedVersion !== undefined && input.expectedVersion !== version - 1) {
        throw new ProblemError({
          type: ProblemType.VERSION_CONFLICT,
          title: 'Version Conflict',
          status: 409,
          detail:
            `Expected version ${input.expectedVersion} but the aggregate is at ` +
            `${version - 1}. Re-read the current state and retry.`,
        });
      }

      // Step 6 — the command itself.
      const commandRow = await client.query<{ id: string }>(
        `INSERT INTO commands (organization_id, space_id, client_command_id, command_type,
                               actor_type, actor_id, device_id, payload, payload_hash,
                               status, request_id, trace_id, issued_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'accepted',$10,$11,$12)
         RETURNING id`,
        [
          input.organizationId,
          input.spaceId,
          input.clientCommandId,
          input.commandType,
          input.actor.type,
          input.actor.id,
          input.actor.deviceId ?? null,
          JSON.stringify(input.payload),
          payloadHash,
          input.requestId ?? null,
          input.traceId ?? null,
          issuedAt.toISOString(),
        ],
      );
      const commandId = commandRow.rows[0]?.id;
      if (!commandId) throw new Error('Failed to record command');

      // The versions of whatever else it changed, while rows may still be locked: nothing takes
      // one after the journal lock below.
      const related = aggregateHint.related ?? [];
      const relatedVersions: number[] = [];
      for (const change of related) {
        relatedVersions.push(await nextVersion(change.aggregateType, change.aggregateId));
      }

      // Step 7 — events. Spec §3.3: every relevant mutation produces one.
      //
      // One command of a space at a time from here to the commit. A sequence is allocated when
      // the row is inserted, not when it is committed, so without this 101 could be visible
      // before 100, and whoever had read up to 101 would never learn of 100: a mission's
      // revision is the highest sequence that touched it, and everything that touches it is in
      // its space. The lock is on the space rather than on the missions affected because which
      // those are can itself be changing: a claim is accepted while its note is being linked.
      //
      // No deadlock can start here. It is the last lock a command takes, after the handler's row
      // locks and the aggregate's, and what follows only inserts rows of its own.
      if (aggregateHint.events.length > 0 || related.some((c) => c.events.length > 0)) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('journal:' || $1, 0))`, [
          input.spaceId,
        ]);
      }
      const eventIds: string[] = [];
      const published: CommandOutput<R>['published'] = [];
      const record = async (change: RelatedChange, changeVersion: number): Promise<void> => {
        for (const event of change.events) {
          const row = await client.query<{ id: string; sequence: string }>(
            `INSERT INTO events (organization_id, space_id, event_type, aggregate_type,
                                 aggregate_id, aggregate_version, command_id, actor_id, payload,
                                 mission_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id, sequence`,
            [
              input.organizationId,
              input.spaceId,
              event.type,
              change.aggregateType,
              change.aggregateId,
              changeVersion,
              commandId,
              input.actor.id,
              JSON.stringify(event.payload),
              event.missionId ?? change.missionId ?? null,
            ],
          );
          const inserted = row.rows[0];
          if (!inserted) throw new Error('Failed to record event');
          eventIds.push(inserted.id);
          published.push({
            sequence: inserted.sequence,
            eventType: event.type,
            spaceId: input.spaceId,
            payload: event.payload,
          });
        }
      };
      await record(
        {
          aggregateType: aggregateHint.aggregateType,
          aggregateId: aggregateHint.aggregateId,
          events: aggregateHint.events,
          ...(aggregateHint.missionId ? { missionId: aggregateHint.missionId } : {}),
        },
        version,
      );
      for (const [index, change] of related.entries()) {
        await record(change, relatedVersions[index]!);
      }

      // Step 9 — outbox jobs. Enqueued in the same transaction as the state they describe, so
      // a job can never reference a row that was rolled back (the transactional outbox
      // pattern; §15.4).
      for (const job of aggregateHint.jobs ?? []) {
        await client.query(
          `INSERT INTO outbox_jobs (organization_id, space_id, job_type, payload,
                                    command_id, trace_id)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [
            input.organizationId,
            input.spaceId,
            job.type,
            JSON.stringify(job.payload),
            commandId,
            input.traceId ?? null,
          ],
        );
      }

      // Step 10 — audit (§19.2, append-only).
      const audit = (entry: HandlerOutcome['audit']) =>
        client.query(
          `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                      resource_type, resource_id, outcome, command_id,
                                      request_id, trace_id, detail)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'allowed',$8,$9,$10,$11)`,
          [
            input.organizationId,
            input.spaceId,
            input.actor.type,
            input.actor.id,
            entry.action,
            entry.resourceType,
            entry.resourceId,
            commandId,
            input.requestId ?? null,
            input.traceId ?? null,
            JSON.stringify(entry.detail ?? {}),
          ],
        );
      await audit(aggregateHint.audit);
      for (const change of aggregateHint.related ?? []) {
        if (!change.audit) continue;
        await audit({
          ...change.audit,
          resourceType: change.aggregateType,
          resourceId: change.aggregateId,
        });
      }

      const output: CommandOutput<R> = {
        commandId,
        clientCommandId: input.clientCommandId,
        status: 'accepted',
        aggregateId: aggregateHint.aggregateId,
        aggregateVersion: version,
        eventIds,
        published,
        result: aggregateHint.result,
      };

      // Record the result for replay. Stored without `published`, because a replay must not
      // re-broadcast changes that subscribers already received.
      await client.query(
        `INSERT INTO idempotency_keys (organization_id, client_command_id, space_id,
                                       payload_hash, command_id, result)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          input.organizationId,
          input.clientCommandId,
          input.spaceId,
          payloadHash,
          commandId,
          JSON.stringify({ ...output, published: [] }),
        ],
      );

      return output;
    },
  );
}
