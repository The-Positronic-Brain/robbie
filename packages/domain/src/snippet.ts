/**
 * Search snippets are HTML: escaped text, with `<b>` around the matched terms and nothing else.
 *
 * `ts_headline` copies the document's own text around its highlight markers, so a passage that
 * contains `<img onerror=…>` came back as live markup, and the web client renders snippets as
 * HTML. Any text that reaches the memory (an imported note, a page an agent captured) could then
 * run script in the reader's session, which in the desktop app sits next to the local file
 * bridge. So the database marks matches with control characters no markup can contain, the
 * whole passage is escaped, and only then do the markers become `<b>`.
 */

/** What the SQL asks `ts_headline` to put around a match. */
export const HIGHLIGHT_START = '\u0002';
export const HIGHLIGHT_STOP = '\u0003';

/** The same markers as SQL, for a `ts_headline` options argument: `'…, ' || HEADLINE_MARKERS_SQL`. */
export const HEADLINE_MARKERS_SQL = `'StartSel=' || chr(2) || ', StopSel=' || chr(3)`;

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

/**
 * Escaped text with `<b>…</b>` where the markers were. A marker that appears in the document
 * itself can at most make some text bold, and an unbalanced one is closed at the end.
 */
export function safeSnippet(raw: string): string {
  let open = false;
  let out = '';
  // The markers are control characters on purpose: no markup, and no ordinary text, holds them.
  // eslint-disable-next-line no-control-regex
  for (const part of escapeHtml(raw).split(/([\u0002\u0003])/u)) {
    if (part === HIGHLIGHT_START) {
      if (!open) out += '<b>';
      open = true;
    } else if (part === HIGHLIGHT_STOP) {
      if (open) out += '</b>';
      open = false;
    } else {
      out += part;
    }
  }
  return open ? `${out}</b>` : out;
}
