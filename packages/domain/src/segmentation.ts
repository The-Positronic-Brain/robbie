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
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;

export function segmentText(text: string, options: SegmentOptions = {}): Segment[] {
  const { maxSegmentChars = 2_000 } = options;
  const segments: Segment[] = [];
  const headingPath: string[] = [];
  let ordinal = 0;
  let cursor = 0;

  // Split on blank lines, keeping enough information to recover absolute offsets.
  const blocks = text.split(/(\n[ \t]*\n)/);

  for (const block of blocks) {
    const start = cursor;
    cursor += block.length;

    const trimmed = block.trim();
    if (trimmed.length === 0) continue;

    // A heading updates the path for everything below it rather than becoming its own
    // segment: "Security > Threat model" is context for the paragraph, not a citation target.
    const heading = HEADING_RE.exec(trimmed);
    if (heading?.[1] && heading[2] !== undefined) {
      const depth = heading[1].length;
      headingPath.length = Math.min(headingPath.length, depth - 1);
      headingPath[depth - 1] = heading[2].trim();
      for (let i = 0; i < depth - 1; i++) headingPath[i] ??= '';
      continue;
    }

    const leading = block.length - block.trimStart().length;
    const blockStart = start + leading;

    for (const piece of splitLongBlock(trimmed, maxSegmentChars)) {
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
