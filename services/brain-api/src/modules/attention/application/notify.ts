import type { Pool } from 'pg';
import { withSystemTransaction, type TenantClient } from '@robbie-brain/db';
import { decideInterruption, type NotificationPriority } from '@robbie-brain/domain';
import type { Broadcaster } from '../../journal/infrastructure/broadcaster.js';

/**
 * Creating a notification (spec §5.1).
 *
 * Every emitter in the system goes through here, so the interruption budget is applied in one
 * place. A caller decides *what happened* and *how much it matters*; it does not decide
 * whether the person's phone lights up, and has no way to.
 *
 * Runs in a system transaction because the emitters have no user context to run in: the most
 * important one is a compute worker completing a transcription, whose transaction belongs to
 * the job's tenant and to no person at all. Both SQL functions it calls are SECURITY DEFINER
 * and do their own authorization — see migration 0021 for why `notify_user` re-checks space
 * access rather than trusting the caller.
 */

export interface NotificationDraft {
  organizationId: string;
  /** Null for something about the installation rather than about a space. */
  spaceId: string | null;
  /** Who this is for. Not "everyone who can read the space" — see 0021. */
  userId: string;
  /** A stable machine name. Interfaces route on this; they must never parse the title. */
  kind: string;
  priority: NotificationPriority;
  title: string;
  body?: string | null;
  subjectType?: 'evidence' | 'mission' | 'claim' | 'open_loop' | null;
  subjectId?: string | null;
  /**
   * Makes the emitter idempotent. A worker whose completion call is retried, or a job that
   * runs twice, must produce one notification — the alternative is that the least reliable
   * network produces the most noise.
   */
  dedupeKey?: string | null;
}

interface AttentionStateRow {
  quiet_from: string | null;
  quiet_to: string | null;
  time_zone: string;
  max_interruptions_per_hour: number;
  min_priority: NotificationPriority;
  urgent_overrides_quiet: boolean;
  interruptions_last_hour: number;
}

/**
 * @returns the new notification's id, or null when nothing was created — the recipient is not
 * entitled to it, or an identical one already exists. Both are ordinary outcomes, not errors:
 * an emitter must never fail the work it was reporting on because the report could not be
 * filed.
 */
export async function notify(
  pool: Pool,
  draft: NotificationDraft,
  broadcaster?: Broadcaster,
): Promise<string | null> {
  const created = await withSystemTransaction(pool, (client) => writeNotification(client, draft));
  if (!created) return null;
  announce(created, draft, broadcaster);
  return created.id;
}

export interface WrittenNotification {
  id: string;
  interrupt: boolean;
  reason: string | null;
}

/** For an emitter whose words come from rows it must still be holding when they are written. */
export async function writeNotification(
  client: TenantClient,
  draft: NotificationDraft,
): Promise<WrittenNotification | null> {
  const state = await client.query<AttentionStateRow>('SELECT * FROM attention_state($1)', [
    draft.userId,
  ]);
  const row = state.rows[0];

  const decision = decideInterruption(draft.priority, {
    quietFrom: row?.quiet_from ?? null,
    quietTo: row?.quiet_to ?? null,
    timeZone: row?.time_zone ?? 'UTC',
    maxInterruptionsPerHour: row?.max_interruptions_per_hour ?? 4,
    minPriority: row?.min_priority ?? 'normal',
    urgentOverridesQuiet: row?.urgent_overrides_quiet ?? true,
    interruptionsLastHour: row?.interruptions_last_hour ?? 0,
  });

  const { rows } = await client.query<{ notify_user: string | null }>(
    'SELECT notify_user($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      draft.organizationId,
      draft.spaceId,
      draft.userId,
      draft.kind,
      draft.priority,
      draft.title,
      draft.body ?? null,
      draft.subjectType ?? null,
      draft.subjectId ?? null,
      draft.dedupeKey ?? null,
      decision.interrupt,
      decision.reason,
    ],
  );
  const id = rows[0]?.notify_user ?? null;
  return id ? { id, interrupt: decision.interrupt, reason: decision.reason } : null;
}

export function announce(
  created: WrittenNotification,
  draft: NotificationDraft,
  broadcaster?: Broadcaster,
): void {
  /*
   * Live delivery, addressed to one person (§17.2). The socket is an accelerator: a client
   * that missed it finds the notification in its inbox on the next poll, which is what every
   * mobile client relies on anyway.
   */
  broadcaster?.publish(draft.organizationId, {
    sequence: '0',
    eventType: 'notification.created',
    spaceId: draft.spaceId,
    userId: draft.userId,
    payload: {
      id: created.id,
      kind: draft.kind,
      priority: draft.priority,
      title: draft.title,
      body: draft.body ?? null,
      subject_type: draft.subjectType ?? null,
      subject_id: draft.subjectId ?? null,
      interrupt: created.interrupt,
      interrupt_reason: created.reason,
    },
  });
}

/**
 * Never let a notification take down the thing it was reporting.
 *
 * The emitters sit at the end of successful work — a transcript that landed, an ingest that
 * failed. If writing the notification throws, the work is still done and the person is better
 * served by a missing banner than by a job marked failed because its announcement was.
 */
export async function notifyQuietly(
  pool: Pool,
  draft: NotificationDraft,
  broadcaster?: Broadcaster,
): Promise<void> {
  try {
    await notify(pool, draft, broadcaster);
  } catch {
    // Deliberately swallowed. The caller's own logger has already recorded the real work.
  }
}
