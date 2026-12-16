import type { FileStanding } from './bridge';

/**
 * A file's standing, in the same vocabulary as a claim's.
 *
 * This is the desktop's one design idea, and it is a claim about the domain rather than a
 * visual convenience. The rail in `@robbie-brain/ui` answers "what is this thing's standing in the
 * brain?" — and a file on this computer has exactly the same four answers a claim does:
 *
 *   captured  the brain holds it, and the bytes on disk still hash to what was sent
 *   changed   the brain holds it, and something beneath it moved       (a claim's `flagged`)
 *   new       it exists, and nothing in the brain rests on it          (a claim's `proposed`)
 *   gone      it is no longer on disk; the evidence it produced remains (a claim's `retracted`)
 *
 * So the rail classes are reused verbatim rather than re-invented for files. A reader who has
 * learned what a dashed rail means in the review queue already knows what it means here, and
 * they are not learning two vocabularies for one question.
 */
const RAIL: Record<FileStanding, string> = {
  captured: 'believed',
  changed: 'flagged',
  new: 'proposed',
  gone: 'retracted',
};

export const railClass = (standing: FileStanding) => `standing standing--${RAIL[standing]}`;

export const FILE_STANDING_LABEL: Record<FileStanding, string> = {
  captured: 'In the brain',
  changed: 'Changed since capture',
  new: 'Not captured',
  gone: 'Gone from disk',
};

export const FILE_STANDING_HELP: Record<FileStanding, string> = {
  captured: 'Sent, and unchanged since. Nothing to do.',
  changed: 'The brain holds an older version of this file. Capture it again to bring it level.',
  new: 'On this computer only. Nothing has been sent.',
  gone: 'Deleted or moved since it was captured. The evidence it produced is unaffected.',
};
