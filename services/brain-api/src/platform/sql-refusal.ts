import { ProblemType } from '@robbie-brain/contracts';
import { ProblemError, conflict, forbidden, notFound } from './problem.js';

/**
 * Refusals raised inside the database (migration 0032), as HTTP problems.
 *
 * Those functions check authority themselves, so the refusal comes from there. Their messages are
 * fixed text written to be shown, with no name or id in them, which is why these three codes may
 * be repeated to a caller when no other database error ever is (§8.4).
 */
export function sqlRefusal(error: unknown): ProblemError | null {
  const { code, message } = error as { code?: unknown; message?: string };
  switch (code) {
    case 'RB403':
      return forbidden(message ?? 'Not allowed.');
    case 'RB404':
      return message
        ? new ProblemError({
            type: ProblemType.NOT_FOUND,
            title: 'Not Found',
            status: 404,
            detail: message,
          })
        : notFound();
    case 'RB409':
      return conflict(message ?? 'Not possible in the current state.');
    default:
      return null;
  }
}
