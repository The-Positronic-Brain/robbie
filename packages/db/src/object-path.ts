import { join } from 'node:path';

/**
 * Where an object's bytes live under the store's root. brain-api writes there; brain-worker
 * removes what a deleted note leaves behind (ADR 0031).
 */
export function objectFilePath(root: string, contentHash: string): string {
  if (!/^[a-f0-9]{64}$/.test(contentHash)) {
    throw new Error('Refusing an object address that is not a digest.');
  }
  return join(root, 'objects', contentHash.slice(0, 2), contentHash.slice(2, 4), contentHash);
}

/**
 * The lock between placing an object and removing it: shared by whoever is about to record that
 * it holds these bytes, exclusive for the removal.
 */
export const OBJECT_LOCK_KEY_SQL = `hashtextextended('object:' || $1, 0)`;
