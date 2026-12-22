import { badRequest } from './problem.js';

/**
 * Opaque cursors over (created_at, id), newest first.
 *
 * Both halves are cast in SQL, so a malformed one must be refused here as a 400 rather than reach
 * the cast and come back as a 500. The timestamp is the `created_at::text` form
 * (`2026-12-21 17:04:23.123456+00`), so it is checked by shape and by being a real date.
 */
export interface KeysetPosition {
  createdAt: string;
  id: string;
}

export const encodeCursor = (position: KeysetPosition): string =>
  Buffer.from(`v1:${position.createdAt}|${position.id}`, 'utf8').toString('base64url');

export function decodeCursor(cursor: string): KeysetPosition {
  const match = /^v1:(.+)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    Buffer.from(cursor, 'base64url').toString('utf8'),
  );
  const [, createdAt, id] = match ?? [];
  if (
    createdAt === undefined ||
    id === undefined ||
    !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/.test(
      createdAt,
    ) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    throw badRequest('`cursor` is not a valid cursor.');
  }
  return { createdAt, id };
}
