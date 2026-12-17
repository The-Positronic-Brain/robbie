import { mkdir, mkdtemp, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectMarkdown, importCommandId, importMarkdown } from './import-markdown.js';

async function vault(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'robbie-md-'));
  await mkdir(path.join(root, 'projects'), { recursive: true });
  await mkdir(path.join(root, '.obsidian'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
  await writeFile(path.join(root, 'inbox.md'), 'A loose thought, no heading.');
  await writeFile(path.join(root, 'projects', 'pilot.md'), '# Pilot\n\nThree clinics.');
  await writeFile(path.join(root, 'projects', 'empty.md'), '   \n');
  await writeFile(path.join(root, 'projects', 'notes.txt'), 'not markdown');
  await writeFile(path.join(root, '.obsidian', 'workspace.md'), 'tool state');
  await writeFile(path.join(root, 'node_modules', 'x', 'README.md'), 'a dependency');
  return root;
}

describe('collectMarkdown', () => {
  it('finds notes, skips tool state, dependencies and other files', async () => {
    const root = await vault();
    const outside = await mkdtemp(path.join(tmpdir(), 'robbie-out-'));
    await writeFile(path.join(outside, 'secret.md'), 'outside the folder');
    await symlink(outside, path.join(root, 'linked'));
    const files = (await collectMarkdown(root)).map((f) => f.relativePath);
    expect(files).toEqual(['inbox.md', 'projects/empty.md', 'projects/pilot.md']);
  });
});

describe('importCommandId', () => {
  it('is a stable UUID for the same file and bytes, and changes when either changes', () => {
    const id = importCommandId('space', 'a.md', 'abc');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(importCommandId('space', 'a.md', 'abc')).toBe(id);
    expect(importCommandId('space', 'a.md', 'abd')).not.toBe(id);
    expect(importCommandId('space', 'b.md', 'abc')).not.toBe(id);
  });
});

describe('importMarkdown', () => {
  it('declares Markdown, titles untitled notes by file name, and skips empty ones', async () => {
    const root = await vault();
    const sent: Record<string, unknown>[] = [];
    const outcomes = await importMarkdown({
      root,
      spaceId: 'space-1',
      send: async (body) => {
        sent.push(body);
        return { evidence_id: `ev-${sent.length}`, status: 'accepted' };
      },
    });

    expect(outcomes.map((o) => [o.path, o.outcome])).toEqual([
      ['inbox.md', 'captured'],
      ['projects/empty.md', 'skipped'],
      ['projects/pilot.md', 'captured'],
    ]);
    expect(sent.every((b) => b.media_type === 'text/markdown')).toBe(true);
    // No heading: the file name. A heading: nothing, the server reads it from the note.
    expect(sent[0]!.title).toBe('inbox');
    expect(sent[1]!.title).toBeUndefined();
    expect((sent[1]!.metadata as { path: string }).path).toBe('projects/pilot.md');
  });

  it('reports a replayed capture as unchanged, and a failure without stopping', async () => {
    const root = await vault();
    let calls = 0;
    const outcomes = await importMarkdown({
      root,
      spaceId: 'space-1',
      send: async () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return { evidence_id: 'ev', status: 'replayed' };
      },
    });
    expect(outcomes.map((o) => o.outcome)).toEqual(['failed', 'skipped', 'unchanged']);
  });
});
