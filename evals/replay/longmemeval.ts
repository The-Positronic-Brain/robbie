import type { Conversation, Session } from './locomo.js';

/**
 * LongMemEval loader (Wu et al., ICLR 2025; `xiaowu0162/longmemeval-cleaned`).
 *
 * Schema verified on 2026-12-16 against `longmemeval_s_cleaned.json` (500 questions, ~48
 * sessions and ~490 turns of haystack each) and `longmemeval_oracle.json`: `question`,
 * `question_type`, `question_date`, `haystack_session_ids`, `haystack_dates`,
 * `haystack_sessions` (lists of `{role, content, has_answer?}`), `answer_session_ids`. A turn
 * with `has_answer: true` is gold evidence. Abstention questions (`_abs`) have no answer to find
 * and are skipped. The `oracle` file holds only the evidence sessions, so it is not a retrieval
 * test; use `_s`.
 *
 * Each question has its own haystack, so each is its own Conversation. The question type goes in
 * `category` through a numeric index so the harness stays dataset-agnostic.
 */

export const LME_TYPES = [
  'single-session-user',
  'single-session-assistant',
  'single-session-preference',
  'multi-session',
  'knowledge-update',
  'temporal-reasoning',
] as const;

interface RawQuestion {
  question_id: string;
  question_type: string;
  question: string;
  answer: string | number;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: { role: string; content: string; has_answer?: boolean }[][];
  answer_session_ids: string[];
}

export function parseLongMemEval(raw: unknown, step = 1, offset = 0): Conversation[] {
  if (!Array.isArray(raw)) throw new Error('LongMemEval file must be a JSON array');
  const out: Conversation[] = [];
  (raw as RawQuestion[]).forEach((q, index) => {
    if (index % step !== offset || q.question_id.endsWith('_abs')) return;
    const evidence: string[] = [];
    const sessions: Session[] = q.haystack_sessions.map((turns, n) => {
      const id = `S${n + 1}`;
      return {
        id,
        dateTime: q.haystack_dates[n] ?? '',
        turns: turns.map((t, i) => {
          if (t.has_answer) evidence.push(`${id}:${i + 1}`);
          return { diaId: `${id}:${i + 1}`, speaker: t.role, text: t.content };
        }),
      };
    });
    if (evidence.length === 0) return;
    out.push({
      sampleId: q.question_id,
      sessions,
      questions: [
        {
          question: q.question,
          answer: q.answer,
          evidence,
          category: LME_TYPES.indexOf(q.question_type as never) + 1,
        },
      ],
    });
  });
  return out;
}

export const lmeCategoryName = (category: number): string => LME_TYPES[category - 1] ?? 'other';
