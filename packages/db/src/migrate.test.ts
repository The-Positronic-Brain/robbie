import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sameMigration } from './migrate.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('sameMigration', () => {
  it('accepts an identical file', () => {
    expect(sameMigration('0005', 'abc', 'abc')).toBe(true);
  });

  it('refuses an edited one', () => {
    expect(sameMigration('0005', 'abc', 'abd')).toBe(false);
  });

  it('accepts 0021 as migrated before the package rename', () => {
    const current = sha(
      readFileSync(
        new URL('../../../infra/migrations/0021_attention.up.sql', import.meta.url),
        'utf8',
      ),
    );
    const beforeRename = '8c9acd2803e2af614405466f52c31639dd1d1c1518ad46da37f184f278eb1cbc';
    expect(sameMigration('0021', beforeRename, current)).toBe(true);
    // The exception names a version; it does not excuse any other migration.
    expect(sameMigration('0020', beforeRename, current)).toBe(false);
  });
});
