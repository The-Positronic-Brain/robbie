import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import type { Broadcaster } from '../../journal/infrastructure/broadcaster.js';
import { notifyQuietly } from './notify.js';

/**
 * The two things a voice note has to say for itself (spec §5.1, §18).
 *
 * These are the emitters that justify the module existing. A recording is dictated in a few
 * seconds and transcribed in anything from ten seconds to several minutes on a busy CPU, so
 * the person who made it has necessarily put their phone away by the time there is anything to
 * read. Without a notification the only way to find out is to open the app and pull down,
 * which is exactly the polling-by-hand that a memory is supposed to remove.
 *
 * The failure case matters more than the success one. A transcription that will never arrive
 * currently changes a row to `failed` and says nothing to anybody; the recording is safe and
 * the person does not know they need to do anything about it. That was the shape of a real
 * afternoon: three notes silently dead, discovered days later.
 *
 * Both are addressed to whoever made the recording — `evidence.created_by` — and not to
 * everyone who can read the space. Being able to read a space is not a reason to be
 * interrupted about somebody else's dictation.
 */

interface EvidenceRecipient {
  createdBy: string | null;
  title: string | null;
}

/**
 * Who to tell, read inside the job's own tenant context.
 *
 * `evidence` has FORCE RLS, so the same query without tenant context returns nothing at all
 * and the notification would be silently skipped rather than obviously broken.
 */
export async function evidenceRecipient(
  pool: Pool,
  scope: { organizationId: string; spaceId: string; servicePrincipalId?: string },
  evidenceId: string,
): Promise<EvidenceRecipient | null> {
  return withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: scope.organizationId,
      spaceIds: [scope.spaceId],
      ...(scope.servicePrincipalId ? { servicePrincipalId: scope.servicePrincipalId } : {}),
    },
    async (client) => {
      const { rows } = await client.query<{ created_by: string | null; title: string | null }>(
        'SELECT created_by, title FROM evidence WHERE id = $1',
        [evidenceId],
      );
      const row = rows[0];
      return row ? { createdBy: row.created_by, title: row.title } : null;
    },
  );
}

/** A short, safe name for a recording. Never the transcript — §24 logs and notifies IDs. */
function describe(title: string | null): string {
  const trimmed = title?.trim();
  if (!trimmed) return 'Your voice note';
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed;
}

export async function notifyTranscriptReady(
  pool: Pool,
  scope: { organizationId: string; spaceId: string; servicePrincipalId?: string },
  evidence: { id: string; segments: number },
  broadcaster?: Broadcaster,
): Promise<void> {
  const recipient = await evidenceRecipient(pool, scope, evidence.id);
  if (!recipient?.createdBy) return;

  await notifyQuietly(
    pool,
    {
      organizationId: scope.organizationId,
      spaceId: scope.spaceId,
      userId: recipient.createdBy,
      kind: 'evidence.transcribed',
      // Ordinary. A transcript arriving is good news, and good news at 03:00 is still an
      // interruption — the budget decides, and `normal` is what lets a quiet hour hold it.
      priority: 'normal',
      title: `${describe(recipient.title)} is ready to read`,
      body:
        evidence.segments === 1
          ? 'The transcript has one line.'
          : `The transcript has ${evidence.segments} lines.`,
      subjectType: 'evidence',
      subjectId: evidence.id,
      // One per recording, forever. A worker retrying its completion call, or a
      // re-transcription after a model change, must not produce a second banner.
      dedupeKey: `evidence.transcribed:${evidence.id}`,
    },
    broadcaster,
  );
}

export async function notifyIngestFailed(
  pool: Pool,
  scope: { organizationId: string; spaceId: string; servicePrincipalId?: string },
  evidence: { id: string; reason: string },
  broadcaster?: Broadcaster,
): Promise<void> {
  const recipient = await evidenceRecipient(pool, scope, evidence.id);
  if (!recipient?.createdBy) return;

  await notifyQuietly(
    pool,
    {
      organizationId: scope.organizationId,
      spaceId: scope.spaceId,
      userId: recipient.createdBy,
      kind: 'evidence.ingest_failed',
      /*
       * High, not urgent. It gets past an ordinary hourly budget, because someone whose
       * recordings are failing needs to know before the fourth one; it does not get past a
       * quiet hour, because nothing here is fixable at 03:00 and the recording is safe either
       * way. `urgent` is reserved for things that lose data if ignored.
       */
      priority: 'high',
      title: `${describe(recipient.title)} could not be transcribed`,
      // The reason, not the recording. This is the one place a person is told why without
      // having to read a queue table (§24 — IDs and reasons, never content).
      body: evidence.reason.slice(0, 300),
      subjectType: 'evidence',
      subjectId: evidence.id,
      dedupeKey: `evidence.ingest_failed:${evidence.id}`,
    },
    broadcaster,
  );
}
