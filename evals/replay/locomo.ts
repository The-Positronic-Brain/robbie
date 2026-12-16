/**
 * LoCoMo loader (Maharana et al., ACL 2024; `snap-research/locomo`, `data/locomo10.json`).
 *
 * Schema verified against the published file on 2026-12-16: a list of 10 samples, each with
 * `conversation` (`speaker_a`, `speaker_b`, and `session_<n>` / `session_<n>_date_time` pairs of
 * turns `{speaker, dia_id, text}`) and `qa` (`{question, answer, evidence: ["D1:3", …],
 * category}`). Categories: 1 multi-hop, 2 temporal, 3 open-domain, 4 single-hop, 5 adversarial
 * (unanswerable — no gold evidence, so retrieval recall is undefined and they are skipped).
 *
 * The file is not vendored: the licence is the dataset's own. Point `ROBBIE_LOCOMO` at a local
 * copy.
 */

export interface Turn {
  diaId: string;
  speaker: string;
  text: string;
}

export interface Session {
  /** `D1`, `D2`, … — the prefix of every `dia_id` inside it. */
  id: string;
  dateTime: string;
  turns: Turn[];
}

export interface Question {
  question: string;
  answer: string | number | null;
  evidence: string[];
  category: number;
}

export interface Conversation {
  sampleId: string;
  sessions: Session[];
  questions: Question[];
}

interface RawTurn {
  speaker: string;
  dia_id: string;
  text: string;
}
interface RawSample {
  sample_id: string;
  conversation: Record<string, unknown>;
  qa: {
    question: string;
    answer?: string | number;
    evidence?: string[];
    category: number;
  }[];
}

const CATEGORY_NAMES: Record<number, string> = {
  1: 'multi-hop',
  2: 'temporal',
  3: 'open-domain',
  4: 'single-hop',
};
export const categoryName = (category: number): string =>
  CATEGORY_NAMES[category] ?? `category-${category}`;

export function parseLocomo(raw: unknown): Conversation[] {
  if (!Array.isArray(raw)) throw new Error('LoCoMo file must be a JSON array of samples');
  return (raw as RawSample[]).map((sample) => {
    const sessions: Session[] = [];
    for (let n = 1; ; n++) {
      const turns = sample.conversation[`session_${n}`] as RawTurn[] | undefined;
      if (!turns) break;
      sessions.push({
        id: `D${n}`,
        dateTime: String(sample.conversation[`session_${n}_date_time`] ?? ''),
        turns: turns.map((t) => ({ diaId: t.dia_id, speaker: t.speaker, text: t.text })),
      });
    }
    const questions = sample.qa
      // Adversarial questions have no gold evidence; there is nothing to retrieve.
      .filter((q) => q.category !== 5 && (q.evidence?.length ?? 0) > 0)
      .map((q) => ({
        question: q.question,
        answer: q.answer ?? null,
        evidence: q.evidence ?? [],
        category: q.category,
      }));
    return { sampleId: sample.sample_id, sessions, questions };
  });
}

/**
 * A session as the text a person would have captured: a dated header, then one paragraph per
 * turn. A blank line between turns is what makes each one its own segment — which is how Robbie
 * already represents a transcribed conversation (one segment per speaker turn, ADR 0018), and
 * what makes a turn-level citation mean something. Left as consecutive lines, a whole session
 * is one segment and "turn recall" silently degenerates into session recall.
 * Returns the text and, for every turn, the character range it occupies — what lets a cited
 * span be mapped back to the turns it covers.
 */
export function renderSession(session: Session): {
  text: string;
  ranges: { diaId: string; start: number; end: number }[];
} {
  let text = `Conversation on ${session.dateTime}\n\n`;
  const ranges: { diaId: string; start: number; end: number }[] = [];
  for (const turn of session.turns) {
    const line = `${turn.speaker}: ${turn.text}`;
    ranges.push({ diaId: turn.diaId, start: text.length, end: text.length + line.length });
    text += `${line}\n\n`;
  }
  return { text, ranges };
}

/** Evidence ids sometimes arrive as `D1:3; D1:5` in one string in the published file. */
export function goldTurns(question: Question): string[] {
  return question.evidence
    .flatMap((e) => e.split(/[;,\s]+/))
    .filter((e) => /^[A-Za-z]+\d+:\d+$/.test(e));
}
