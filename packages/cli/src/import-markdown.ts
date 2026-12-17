/**
 * `brain import markdown` — load a folder of Markdown notes into one space (issue #2).
 *
 * A folder of notes (an Obsidian vault, a docs directory, a Zettelkasten) is the most common
 * thing a person already has when they start using a second brain. Each `.md` file becomes one
 * text capture declared as `text/markdown`, so the server keeps fenced code whole, leaves front
 * matter out of what can be cited, and takes the title from the note.
 *
 * Re-running is safe. The idempotency key is derived from the space, the relative path and the
 * bytes, so an unchanged file replays its first result instead of being captured twice, and a
 * changed file is captured as new evidence (the old version stays, as all evidence does).
 *
 * Hidden directories (`.git`, `.obsidian`, `.trash`) and `node_modules` are skipped: they hold
 * tool state, not notes. Symbolic links are not followed, so an import cannot wander out of
 * the folder it was pointed at.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { markdownTitle } from '@robbie-brain/domain';

const MARKDOWN = /\.(md|markdown|mdown|mkd)$/i;
const SKIP_DIRS = new Set(['node_modules']);
/** The server's limit on a text capture. A bigger file is reported, not truncated. */
export const MAX_NOTE_BYTES = 1_000_000;

export interface MarkdownFile {
  /** Relative to the import root, with forward slashes on every platform. */
  relativePath: string;
  absolutePath: string;
}

/** Every Markdown file under [root], sorted, without following links or entering tool state. */
export async function collectMarkdown(root: string): Promise<MarkdownFile[]> {
  const found: MarkdownFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(absolutePath);
      } else if (entry.isFile() && MARKDOWN.test(entry.name)) {
        found.push({
          absolutePath,
          relativePath: path.relative(root, absolutePath).split(path.sep).join('/'),
        });
      }
    }
  };
  await walk(root);
  return found.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** A stable UUID (version 8, RFC 9562) for "this file, with these bytes, in this space". */
export function importCommandId(spaceId: string, relativePath: string, sha256: string): string {
  const bytes = createHash('sha256')
    .update(`robbie.import.markdown:${spaceId}:${relativePath}:${sha256}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ImportOutcome {
  path: string;
  outcome: 'captured' | 'unchanged' | 'skipped' | 'failed';
  evidenceId?: string;
  detail?: string;
}

/** What a capture request looks like; injected so the walk can be tested without a server. */
export type SendCapture = (body: Record<string, unknown>) => Promise<{
  evidence_id: string;
  status: string;
}>;

export async function importMarkdown(options: {
  root: string;
  spaceId: string;
  send: SendCapture;
  /** Called after each file, for progress. */
  onFile?: (outcome: ImportOutcome) => void;
}): Promise<ImportOutcome[]> {
  const root = path.resolve(options.root);
  const outcomes: ImportOutcome[] = [];
  const report = (outcome: ImportOutcome) => {
    outcomes.push(outcome);
    options.onFile?.(outcome);
  };

  for (const file of await collectMarkdown(root)) {
    try {
      const info = await stat(file.absolutePath);
      if (info.size > MAX_NOTE_BYTES) {
        report({ path: file.relativePath, outcome: 'skipped', detail: 'larger than 1 MB' });
        continue;
      }
      const bytes = await readFile(file.absolutePath);
      const text = bytes.toString('utf8');
      if (text.trim().length === 0) {
        report({ path: file.relativePath, outcome: 'skipped', detail: 'empty' });
        continue;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const result = await options.send({
        client_command_id: importCommandId(options.spaceId, file.relativePath, sha256),
        space_id: options.spaceId,
        kind: 'text',
        media_type: 'text/markdown',
        // Files the person kept, not necessarily wrote (ADR 0024): a search restricted to what
        // they wrote themselves leaves these out.
        source_type: 'import',
        text,
        // No title: the server takes it from front matter or the first heading. A note with
        // neither gets the file name, which is what a person would call it.
        ...(markdownTitle(text) !== null
          ? {}
          : { title: path.basename(file.relativePath).replace(MARKDOWN, '') }),
        occurred_at: info.mtime.toISOString(),
        metadata: {
          source: 'markdown-import',
          path: file.relativePath,
          file_sha256: sha256,
          file_size: info.size,
        },
      });
      report({
        path: file.relativePath,
        outcome: result.status === 'replayed' ? 'unchanged' : 'captured',
        evidenceId: result.evidence_id,
      });
    } catch (error) {
      report({
        path: file.relativePath,
        outcome: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}
