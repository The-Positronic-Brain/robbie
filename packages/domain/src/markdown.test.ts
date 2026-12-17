import { describe, expect, it } from 'vitest';
import { isMarkdownPath, markdownTitle, parseFrontMatter } from './markdown.js';
import { segmentText } from './segmentation.js';

const NOTE = [
  '---',
  'title: "Pilot plan"',
  'tags: [clinic, pilot]',
  'date: 2026-12-01',
  '---',
  '# Pilot',
  '',
  'Three clinics in February.',
  '',
  '## Setup',
  '',
  '```bash',
  '# install deps',
  'pnpm install',
  '',
  'pnpm dev',
  '```',
  '',
  'Then open the app.',
].join('\n');

describe('front matter', () => {
  it('reads top-level fields and where the body starts', () => {
    const front = parseFrontMatter(NOTE);
    expect(front.fields).toMatchObject({ title: 'Pilot plan', date: '2026-12-01' });
    expect(NOTE.slice(front.end).startsWith('# Pilot')).toBe(true);
  });

  it('is only front matter at the very top', () => {
    expect(parseFrontMatter('Intro\n---\ntitle: x\n---\n').end).toBe(0);
  });
});

describe('markdownTitle', () => {
  it('prefers the front matter title', () => {
    expect(markdownTitle(NOTE)).toBe('Pilot plan');
  });

  it('falls back to the first level-1 heading, never one inside code', () => {
    expect(markdownTitle('```\n# not a title\n```\n\n# Real title\n')).toBe('Real title');
    expect(markdownTitle('Just prose.')).toBeNull();
  });
});

describe('isMarkdownPath', () => {
  it('recognises the usual extensions, case-insensitively', () => {
    expect(isMarkdownPath('notes/Plan.MD')).toBe(true);
    expect(isMarkdownPath('a.markdown')).toBe(true);
    expect(isMarkdownPath('a.txt')).toBe(false);
    expect(isMarkdownPath(undefined)).toBe(false);
  });
});

describe('segmentText({ markdown: true })', () => {
  const segments = segmentText(NOTE, { markdown: true });

  it('does not cite the front matter', () => {
    expect(segments.some((s) => s.content.includes('tags:'))).toBe(false);
  });

  it('keeps a fenced block whole across its blank line, and its # line is not a heading', () => {
    const code = segments.find((s) => s.content.startsWith('```bash'));
    expect(code?.content).toContain('pnpm install\n\npnpm dev');
    expect(code?.headingPath).toEqual(['Pilot', 'Setup']);
    const after = segments.find((s) => s.content === 'Then open the app.');
    expect(after?.headingPath).toEqual(['Pilot', 'Setup']);
  });

  it('keeps offsets into the original text', () => {
    for (const s of segments) expect(NOTE.slice(s.startOffset, s.endOffset)).toBe(s.content);
  });

  it('leaves plain-text segmentation unchanged', () => {
    const plain = segmentText(NOTE);
    // Without the flag the code block is cut at its blank line and the front matter is a
    // segment — the behaviour plain text has always had, kept so existing captures do not move.
    expect(plain.some((s) => s.content === 'pnpm dev\n```')).toBe(true);
    expect(plain.some((s) => s.content.includes('tags:'))).toBe(true);
  });
});
