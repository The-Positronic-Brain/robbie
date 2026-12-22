import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import {
  AttentionPreferences,
  MarkNotificationsReadBody,
  MarkNotificationsReadResult,
  NotificationList,
  ProblemDetails,
  UpdateAttentionPreferencesBody,
} from '@robbie-brain/contracts';
import { noteNotificationTitle } from '../modules/attention/application/evidence-notifications.js';
import { isUser } from '../modules/identity/domain/principal.js';
import { badRequest, forbidden } from '../platform/problem.js';

/**
 * The inbox and the budget (spec §5.1).
 *
 * Two questions an interface asks, kept apart deliberately:
 *
 *   "what is waiting for me"     GET /v1/notifications
 *   "what may interrupt me"      GET/PUT /v1/attention/preferences
 *
 * A client never decides the second for itself. It reads `interrupt` off each notification and
 * does what it says — see `decideInterruption` in @robbie-brain/domain for why that decision is the
 * server's, made once, and recorded rather than recomputed.
 */

interface RouteDeps {
  pool: Pool;
}

function requireUser(request: FastifyRequest) {
  const principal = request.ctx.principal;
  if (!principal || !isUser(principal)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { user: principal, organizationId };
}

interface NotificationRow {
  id: string;
  space_id: string | null;
  kind: string;
  priority: string;
  title: string;
  body: string | null;
  subject_type: string | null;
  subject_id: string | null;
  interrupt: boolean;
  interrupt_reason: string | null;
  created_at: Date;
  read_at: Date | null;
}

const toWire = (row: NotificationRow) => ({
  ...row,
  created_at: row.created_at.toISOString(),
  read_at: row.read_at?.toISOString() ?? null,
});

export async function registerNotificationRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): Promise<void> {
  const { pool } = deps;

  /*
   * A banner is stored with the name the note had then. It is shown with the name it has now,
   * read under the reader's own access: somebody else may have renamed it, and nobody may write
   * another person's inbox.
   */
  const named = async <T extends ReturnType<typeof toWire>>(
    userId: string,
    organizationId: string,
    items: T[],
  ): Promise<T[]> => {
    const about = items.filter(
      (n) => n.space_id && n.subject_id && noteNotificationTitle(n.kind, null),
    );
    if (about.length === 0) return items;
    const titles = await withTenantTransaction(
      pool,
      {
        userId,
        organizationId,
        spaceIds: [...new Set(about.map((n) => n.space_id!))],
        readOnly: true,
      },
      async (client) => {
        // Given names only: an automatic one is the note's own words, and phones show this on a
        // locked screen.
        const { rows } = await client.query<{ id: string; title: string | null }>(
          'SELECT id, title FROM evidence WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
          [about.map((n) => n.subject_id)],
        );
        return new Map(rows.map((row) => [row.id, row.title]));
      },
    );
    return items.map((n) => {
      const title = titles.has(n.subject_id!)
        ? noteNotificationTitle(n.kind, titles.get(n.subject_id!)!)
        : null;
      return title ? { ...n, title } : n;
    });
  };

  app.get(
    '/v1/notifications',
    {
      schema: {
        operationId: 'listNotifications',
        description:
          'The signed-in person’s inbox. `interrupt` says whether each one earned an ' +
          'interruption when it arrived (spec §5.1); clients obey it rather than deciding.',
        querystring: Type.Object({
          status: Type.Optional(
            Type.Union([Type.Literal('unread'), Type.Literal('all')], {
              description: 'Default `unread`. Dismissed notifications are never listed.',
            }),
          ),
          /**
           * Only what the person has not yet been told about out loud. This is the query a
           * phone makes when it wakes up: everything else belongs in the inbox but must not
           * produce a second buzz for something already shown.
           */
          undelivered: Type.Optional(Type.Boolean()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
        response: { 200: NotificationList, 403: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const query = request.query as { status?: string; undelivered?: boolean; limit?: number };
      const unreadOnly = (query.status ?? 'unread') === 'unread';

      const inbox = await withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          // `notifications_read` (migration 0021) is the scope. The predicates below narrow
          // what is shown; they are not what keeps another person's inbox out of this one.
          const { rows } = await client.query<NotificationRow>(
            `SELECT id, space_id, kind, priority, title, body, subject_type, subject_id,
                    interrupt, interrupt_reason, created_at, read_at
               FROM notifications
              WHERE dismissed_at IS NULL
                AND ($1::boolean IS NOT TRUE OR read_at IS NULL)
                AND ($2::boolean IS NOT TRUE OR (delivered_at IS NULL AND interrupt))
              ORDER BY created_at DESC
              LIMIT $3`,
            [unreadOnly, query.undelivered === true, query.limit ?? 50],
          );

          /*
           * Marking delivery here rather than in a separate call.
           *
           * A client that has to confirm delivery in a second request will sometimes not make
           * it — the process is killed, the network drops — and the notification buzzes again
           * on the next poll. Since `undelivered` exists precisely to prevent a second buzz,
           * the safer failure is a notification shown once and recorded as shown, than one
           * recorded as unshown and repeated indefinitely.
           */
          if (query.undelivered === true && rows.length > 0) {
            await client.query(
              'UPDATE notifications SET delivered_at = now() WHERE id = ANY($1::uuid[])',
              [rows.map((row) => row.id)],
            );
          }

          const counted = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM notifications
              WHERE read_at IS NULL AND dismissed_at IS NULL`,
          );

          return {
            items: rows.map(toWire),
            unread_count: Number(counted.rows[0]?.count ?? '0'),
            next_cursor: null,
          };
        },
      );
      return { ...inbox, items: await named(user.userId, organizationId, inbox.items) };
    },
  );

  app.post(
    '/v1/notifications/read',
    {
      schema: {
        operationId: 'markNotificationsRead',
        description: 'Mark specific notifications read, or all of them when `ids` is omitted.',
        body: MarkNotificationsReadBody,
        response: { 200: MarkNotificationsReadResult, 403: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as MarkNotificationsReadBody;

      return withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          const marked = await client.query(
            `UPDATE notifications
                SET read_at = now()
              WHERE read_at IS NULL
                AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))`,
            [body.ids ?? null],
          );

          const counted = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM notifications
              WHERE read_at IS NULL AND dismissed_at IS NULL`,
          );

          return {
            marked: marked.rowCount ?? 0,
            unread_count: Number(counted.rows[0]?.count ?? '0'),
          };
        },
      );
    },
  );

  app.get(
    '/v1/attention/preferences',
    {
      schema: {
        operationId: 'getAttentionPreferences',
        description: 'The interruption budget (spec §5.1). Defaults are returned when unset.',
        response: { 200: AttentionPreferences },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      return readPreferences(pool, user.userId, organizationId);
    },
  );

  app.put(
    '/v1/attention/preferences',
    {
      schema: {
        operationId: 'updateAttentionPreferences',
        description:
          'Change the interruption budget. Partial: omitted fields keep their current value.',
        body: UpdateAttentionPreferencesBody,
        response: { 200: AttentionPreferences, 400: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as UpdateAttentionPreferencesBody;

      // Both or neither. A half-set window would be stored as a permanent, invisible quiet
      // hour, and the person who set it would experience it as the app having stopped working.
      const from = 'quiet_from' in body ? body.quiet_from : undefined;
      const to = 'quiet_to' in body ? body.quiet_to : undefined;
      if (from !== undefined || to !== undefined) {
        const bothPresent = Boolean(from) === Boolean(to);
        if (!bothPresent) {
          throw badRequest('quiet_from and quiet_to must be set together, or both cleared.');
        }
      }

      await withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          // One upsert with COALESCE for the partial semantics: reading, merging and writing
          // in three statements would lose a concurrent change from another device between
          // the read and the write.
          await client.query(
            `INSERT INTO attention_preferences AS p
               (user_id, quiet_from, quiet_to, time_zone, max_interruptions_per_hour,
                min_priority, urgent_overrides_quiet)
             VALUES ($1, $2::time, $3::time, COALESCE($4, 'UTC'), COALESCE($5, 4),
                     COALESCE($6, 'normal'), COALESCE($7, true))
             ON CONFLICT (user_id) DO UPDATE SET
               -- Quiet hours are set and cleared together, so they are written as a pair
               -- whenever either was named, and left alone when neither was.
               quiet_from = CASE WHEN $8 THEN $2::time ELSE p.quiet_from END,
               quiet_to   = CASE WHEN $8 THEN $3::time ELSE p.quiet_to END,
               time_zone  = COALESCE($4, p.time_zone),
               max_interruptions_per_hour = COALESCE($5, p.max_interruptions_per_hour),
               min_priority = COALESCE($6, p.min_priority),
               urgent_overrides_quiet = COALESCE($7, p.urgent_overrides_quiet),
               updated_at = now()`,
            [
              user.userId,
              from ?? null,
              to ?? null,
              body.time_zone ?? null,
              body.max_interruptions_per_hour ?? null,
              body.min_priority ?? null,
              body.urgent_overrides_quiet ?? null,
              from !== undefined || to !== undefined,
            ],
          );
        },
      );

      return readPreferences(pool, user.userId, organizationId);
    },
  );
}

async function readPreferences(pool: Pool, userId: string, organizationId: string) {
  return withTenantTransaction(pool, { userId, organizationId, spaceIds: [] }, async (client) => {
    const { rows } = await client.query<{
      quiet_from: string | null;
      quiet_to: string | null;
      time_zone: string;
      max_interruptions_per_hour: number;
      min_priority: string;
      urgent_overrides_quiet: boolean;
    }>(
      `SELECT to_char(quiet_from, 'HH24:MI') AS quiet_from,
                to_char(quiet_to, 'HH24:MI')   AS quiet_to,
                time_zone, max_interruptions_per_hour, min_priority, urgent_overrides_quiet
           FROM attention_preferences WHERE user_id = $1`,
      [userId],
    );

    // The defaults are stated in one place — migration 0021's column defaults — and mirrored
    // here for a person who has never opened the settings screen. They match on purpose;
    // if they ever diverge, the notification a worker creates and the preferences a phone
    // displays would describe different rules.
    return (
      rows[0] ?? {
        quiet_from: null,
        quiet_to: null,
        time_zone: 'UTC',
        max_interruptions_per_hour: 4,
        min_priority: 'normal',
        urgent_overrides_quiet: true,
      }
    );
  });
}
