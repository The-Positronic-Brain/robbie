/**
 * Markdown, as far as the memory needs to understand it (issue #2).
 *
 * A Markdown note is stored exactly as written; nothing here rewrites it. What changes is how it
 * is cut into citable segments and what it is called:
 *
 * - **Front matter** (a `---` block at the very top, as Obsidian, Jekyll and Hugo write it) is
 *   metadata about the note, not something it says. It is not a citation target.
 * - **Fenced code** (```` ``` ```` or `~~~`) is one unit. A blank line inside a code block does
 *   not end it, and `# comment` inside a shell script is not a heading.
 * - **The title** is the front matter's `title:`, else the first level-1 heading.
 *
 * Deliberately not a Markdown parser. The segmenter only needs block boundaries, and a full
 * CommonMark implementation would be a dependency whose every release could move a citation.
 */

export type TextMediaType = 'text/plain' | 'text/markdown';

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdown', '.mkd'];

/** Whether a file name names a Markdown file. Used when a client sends a path but no type. */
export function isMarkdownPath(path: string | undefined | null): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface FrontMatter {
  /** Top-level `key: value` pairs, values unquoted. Nested YAML is kept in the text, not here. */
  fields: Record<string, string>;
  /** Offset of the first character after the closing fence line; 0 when there is none. */
  end: number;
}

const FRONT_MATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/**
 * Read a front-matter block, if the text starts with one.
 *
 * Only the opening line counts: a `---` further down is a thematic break, not metadata.
 */
export function parseFrontMatter(text: string): FrontMatter {
  const match = FRONT_MATTER_RE.exec(text);
  if (!match) return { fields: {}, end: 0 };
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!pair?.[1]) continue;
    const value = (pair[2] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value.length > 0) fields[pair[1].toLowerCase()] = value;
  }
  return { fields, end: match[0].length };
}

const FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

/**
 * Whether the fence state flips across these lines: returns the fence that is still open at the
 * end, or null. [open] is the fence open on entry.
 */
export function trackFences(lines: string[], open: string | null): string | null {
  let current = open;
  for (const line of lines) {
    const fence = FENCE_RE.exec(line)?.[1];
    if (!fence) continue;
    if (current === null) {
      current = fence;
    } else if (fence[0] === current[0] && fence.length >= current.length) {
      // A closing fence uses the same character and is at least as long (CommonMark §4.5).
      current = null;
    }
  }
  return current;
}

/** The note's own title: front matter `title:`, else the first `# ` heading outside code. */
export function markdownTitle(text: string): string | null {
  const front = parseFrontMatter(text);
  const fromFront = front.fields.title;
  if (fromFront) return fromFront.slice(0, 500);

  let fence: string | null = null;
  for (const line of text.slice(front.end).split(/\r?\n/)) {
    const wasOpen = fence;
    fence = trackFences([line], fence);
    if (wasOpen !== null || FENCE_RE.test(line)) continue;
    const heading = /^#[ \t]+(.+?)[ \t#]*$/.exec(line);
    if (heading?.[1]) return heading[1].trim().slice(0, 500);
  }
  return null;
}
