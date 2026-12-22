import {
  applyDerivedTitle,
  modelTitleIsStale,
  refreshDerivedTitle,
  type TenantClient,
} from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { forbidden, notFound } from '../../../platform/problem.js';

/**
 * evidence.rename — a person names a note, or takes the name away.
 *
 * Only `title` is theirs to set; `auto_title` is left in place, so clearing the name shows the
 * automatic one again, and automatic writes are already refused while a name is given.
 */

export interface RenameNotePayload {
  evidenceId: string;
  title: string | null;
}

export interface RenameNoteResult {
  title: string | null;
  titleIsAuto: boolean;
}

export async function renameNoteHandler(
  client: TenantClient,
  input: CommandInput<RenameNotePayload>,
): Promise<HandlerOutcome<RenameNoteResult>> {
  const { evidenceId, title } = input.payload;
  if (input.actor.type !== 'user') throw forbidden('Only a person can name a note.');

  // The row a model title being applied also holds.
  const { rows } = await client.query<{ kind: string; title: string | null }>(
    `SELECT kind, title FROM evidence WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [evidenceId],
  );
  const note = rows[0];
  if (!note) throw notFound();

  const changed = note.title !== title;
  if (changed) {
    await client.query(`UPDATE evidence SET title = $2, updated_at = now() WHERE id = $1`, [
      evidenceId,
      title,
    ]);
    if (title === null) {
      // A model title of words corrected while the note had a name gives way to the current ones.
      const retitle = (await modelTitleIsStale(client, evidenceId))
        ? refreshDerivedTitle
        : applyDerivedTitle;
      await retitle(client, evidenceId, note.kind === 'audio' ? 'transcript' : 'text');
    }
  }

  const shown = await client.query<{ title: string | null; title_is_auto: boolean }>(
    `SELECT COALESCE(title, auto_title) AS title,
            (title IS NULL AND auto_title IS NOT NULL) AS title_is_auto
       FROM evidence WHERE id = $1`,
    [evidenceId],
  );

  return {
    aggregateType: 'evidence',
    aggregateId: evidenceId,
    events: changed ? [{ type: 'evidence.renamed', payload: { evidence_id: evidenceId } }] : [],
    // The worker knows whether this installation makes model titles; this process does not.
    ...(changed && title === null
      ? { jobs: [{ type: 'evidence.retitle', payload: { evidence_id: evidenceId } }] }
      : {}),
    audit: { action: 'evidence.rename', resourceType: 'evidence', resourceId: evidenceId },
    result: { title: shown.rows[0]!.title, titleIsAuto: shown.rows[0]!.title_is_auto },
  };
}
