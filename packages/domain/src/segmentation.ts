/**
 * Text segmentation (spec §11.2 step 7: "se crean segments con posición y parent context").
 *
 * Segments are the unit a citation points at (§12.1 step 12), so the boundaries have to be
 * meaningful to a reader: a citation into the middle of an arbitrary 512-character window is
 * technically precise and practically useless. We split on blank lines — the author's own
 * paragraph boundaries — and only fall back to sentence splitting when a paragraph is too
 * long to be a useful citation target.
 *
 * This is deliberately pure and dependency-free. Richer parsing (PDF, DOCX, OCR) arrives in
 * Fase 3 as workers that produce the same segment shape.
 */

import { parseFrontMatter, trackFences } from './markdown.js';

export interface Segment {
  ordinal: number;
  content: string;
  /** Offsets into the ORIGINAL text, so a citation can quote the source exactly. */
  startOffset: number;
  endOffset: number;
  /** Markdown heading trail above this segment, outermost first. */
  headingPath: string[];
}

export interface SegmentOptions {
  /** Above this length a paragraph is split further, in characters. */
  maxSegmentChars?: number;
  /**
   * Treat the text as Markdown (issue #2): skip a leading front-matter block, and keep a fenced
   * code block whole — blank lines inside it do not end it, and `#` lines inside it are not
   * headings. Off by default, so a plain-text capture segments exactly as before.
   */
  markdown?: boolean;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;

export function segmentText(text: string, options: SegmentOptions = {}): Segment[] {
  const { maxSegmentChars = 2_000, markdown = false } = options;
  const segments: Segment[] = [];
  const headingPath: string[] = [];
  let ordinal = 0;
  // Front matter is metadata about the note, not something it says. Offsets stay absolute:
  // the cursor simply starts after it.
  const bodyStart = markdown ? parseFrontMatter(text).end : 0;
  let cursor = bodyStart;

  // Split on blank lines, keeping enough information to recover absolute offsets.
  const raw = text.slice(bodyStart).split(/(\n[ \t]*\n)/);
  const blocks = markdown ? joinFencedBlocks(raw) : raw.map((block) => ({ block, code: false }));

  for (const { block, code } of blocks) {
    const start = cursor;
    cursor += block.length;

    const trimmed = block.trim();
    if (trimmed.length === 0) continue;

    // A heading updates the path for everything below it rather than becoming its own
    // segment: "Security > Threat model" is context for the paragraph, not a citation target.
    // Never inside fenced code, where `# install deps` is a shell comment.
    const heading = code ? null : HEADING_RE.exec(trimmed);
    if (heading?.[1] && heading[2] !== undefined) {
      const depth = heading[1].length;
      headingPath.length = Math.min(headingPath.length, depth - 1);
      headingPath[depth - 1] = heading[2].trim();
      for (let i = 0; i < depth - 1; i++) headingPath[i] ??= '';
      continue;
    }

    const leading = block.length - block.trimStart().length;
    const blockStart = start + leading;

    // Code is cited whole: sentence-splitting a script produces fragments nobody can read.
    const pieces = code
      ? [{ content: trimmed, offset: 0 }]
      : splitLongBlock(trimmed, maxSegmentChars);
    for (const piece of pieces) {
      segments.push({
        ordinal: ordinal++,
        content: piece.content,
        startOffset: blockStart + piece.offset,
        endOffset: blockStart + piece.offset + piece.content.length,
        headingPath: headingPath.filter((h) => h.length > 0),
      });
    }
  }

  return segments;
}

/**
 * Re-join blank-line blocks that fall inside one fenced code block.
 *
 * The split above runs on the raw text and knows nothing about fences, so a code block with an
 * empty line in it arrives as several pieces. Concatenating the pieces (and the separators
 * between them) restores it exactly, which keeps every offset correct.
 */
function joinFencedBlocks(parts: string[]): { block: string; code: boolean }[] {
  const out: { block: string; code: boolean }[] = [];
  let open: string | null = null;
  let pending = '';
  for (const part of parts) {
    if (open !== null) {
      pending += part;
      open = trackFences(part.split('\n'), open);
      if (open === null) {
        out.push({ block: pending, code: true });
        pending = '';
      }
      continue;
    }
    const startsCode = /^\s*(`{3,}|~{3,})/.test(part);
    const after = trackFences(part.split('\n'), null);
    if (after !== null) {
      open = after;
      pending = part;
    } else {
      out.push({ block: part, code: startsCode });
    }
  }
  // An unclosed fence runs to the end of the document (CommonMark §4.5).
  if (pending.length > 0) out.push({ block: pending, code: true });
  return out;
}

/** Split an over-long paragraph on sentence boundaries, never mid-word. */
function splitLongBlock(block: string, maxChars: number): { content: string; offset: number }[] {
  if (block.length <= maxChars) return [{ content: block, offset: 0 }];

  const pieces: { content: string; offset: number }[] = [];
  // Keep the delimiter with the sentence it ends.
  const sentences = block.split(/(?<=[.!?])\s+/);

  let buffer = '';
  let bufferOffset = 0;
  let scanned = 0;

  for (const sentence of sentences) {
    const candidate = buffer.length === 0 ? sentence : `${buffer} ${sentence}`;
    if (candidate.length > maxChars && buffer.length > 0) {
      pieces.push({ content: buffer, offset: bufferOffset });
      bufferOffset = scanned;
      buffer = sentence;
    } else {
      if (buffer.length === 0) bufferOffset = scanned;
      buffer = candidate;
    }
    scanned += sentence.length + 1;
  }
  if (buffer.length > 0) pieces.push({ content: buffer, offset: bufferOffset });
  return pieces;
}
