import { readFileSync, writeFileSync } from 'node:fs';
import type { SessionCase } from './score.js';

/**
 * Turns LoCoMo into extraction cases: one per session, segments are the turns (segment id =
 * the dataset's own `dia_id`), reference facts are that session's `observation` entries.
 *
 *   tsx evals/extraction/export.ts locomo10.json cases.json [maxSessions]
 *
 * The cases file is what `run_extraction.py` reads and `score.ts` scores against.
 */

interface Sample {
  sample_id: string;
  conversation: Record<string, unknown>;
  observation: Record<string, Record<string, [string, string][]>>;
}

export function buildCases(raw: Sample[], maxSessions = Infinity): SessionCase[] {
  const cases: SessionCase[] = [];
  for (const sample of raw) {
    for (let n = 1; ; n++) {
      const turns = sample.conversation[`session_${n}`] as
        { speaker: string; dia_id: string; text: string }[] | undefined;
      if (!turns) break;
      const observations = sample.observation[`session_${n}_observation`] ?? {};
      const reference = Object.values(observations)
        .flat()
        // A few annotations point at several turns ("D8:6; D9:17") or none; keep clean ones.
        .filter(([, id]) => turns.some((t) => t.dia_id === id))
        .map(([fact, id]) => ({ fact, segment_id: id }));
      if (reference.length === 0) continue;
      cases.push({
        key: `${sample.sample_id}/D${n}`,
        segments: turns.map((t) => ({ segment_id: t.dia_id, text: `${t.speaker}: ${t.text}` })),
        reference,
      });
      if (cases.length >= maxSessions) return cases;
    }
  }
  return cases;
}

if (process.argv[1]?.endsWith('export.ts')) {
  const [, , input, output, max] = process.argv;
  if (!input || !output) throw new Error('usage: export.ts <locomo10.json> <cases.json> [max]');
  const cases = buildCases(JSON.parse(readFileSync(input, 'utf8')), max ? Number(max) : Infinity);
  writeFileSync(output, JSON.stringify(cases));
  console.log(
    `${cases.length} sessions, ${cases.reduce((s, c) => s + c.reference.length, 0)} reference facts`,
  );
}
