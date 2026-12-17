import { describe, expect, it } from 'vitest';
import { HIGHLIGHT_START as S, HIGHLIGHT_STOP as E, safeSnippet } from './snippet.js';

describe('safeSnippet', () => {
  it('escapes the passage and turns only the markers into <b>', () => {
    expect(safeSnippet(`${S}kestrel${E} window <img src=x onerror=alert(1)>`)).toBe(
      '<b>kestrel</b> window &lt;img src=x onerror=alert(1)&gt;',
    );
  });

  it('never lets the document close or open real markup', () => {
    expect(safeSnippet(`</b><script>x</script> ${S}a${E}`)).toBe(
      '&lt;/b&gt;&lt;script&gt;x&lt;/script&gt; <b>a</b>',
    );
  });

  it('balances stray markers instead of leaking an open tag', () => {
    expect(safeSnippet(`${S}${S}a`)).toBe('<b>a</b>');
    expect(safeSnippet(`a${E}b`)).toBe('ab');
  });

  it('escapes quotes and ampersands', () => {
    expect(safeSnippet(`"Tom" & 'Jerry'`)).toBe('&quot;Tom&quot; &amp; &#39;Jerry&#39;');
  });
});
