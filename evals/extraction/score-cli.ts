import { readFileSync, writeFileSync } from 'node:fs';
import { scoreExtraction, type SessionCase, type SessionResult } from './score.js';

/**
 *   tsx evals/extraction/score-cli.ts cases.json claims.json [review-sample.md]
 *
 * Prints the score and, if a third path is given, writes 40 grounded claims drawn evenly across
 * the run for a person to mark right or wrong — the one number this harness cannot produce.
 */
const [, , casesPath, claimsPath, samplePath] = process.argv;
if (!casesPath || !claimsPath) throw new Error('usage: score-cli.ts <cases> <claims> [sample.md]');

const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as SessionCase[];
const results = JSON.parse(readFileSync(claimsPath, 'utf8')) as SessionResult[];
const score = scoreExtraction(cases, results);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(
  [
    `sessions                 ${score.sessions}`,
    `reference facts          ${score.referenceFacts}`,
    `claims produced          ${score.claimsProduced}  (${score.claimsPerSession.toFixed(1)} kept per session)`,
    `quote grounded           ${pct(score.groundedRate)}`,
    `cites unknown segment    ${pct(score.unknownSegmentRate)}`,
    `recall by citation       ${pct(score.recallByCitation)}`,
    `recall by wording        ${pct(score.recallByWording)}`,
    `precision proxy (lower)  ${pct(score.precisionProxy)}`,
  ].join('\n'),
);

if (samplePath) {
  const text = new Map(
    cases.flatMap((c) => c.segments.map((s) => [`${c.key}|${s.segment_id}`, s.text])),
  );
  const all = results.flatMap((r) => r.claims.map((c) => ({ key: r.key, ...c })));
  const step = Math.max(1, Math.floor(all.length / 40));
  const lines = ['# Extraction review sample', '', 'Mark each: correct / wrong / unsupported.', ''];
  all
    .filter((_, i) => i % step === 0)
    .slice(0, 40)
    .forEach((c, i) => {
      lines.push(
        `## ${i + 1}. ${c.key} ${c.segment_id}`,
        `- turn: ${text.get(`${c.key}|${c.segment_id}`) ?? '(unknown segment)'}`,
        `- claim: ${c.statement}`,
        `- quote: ${c.quote}`,
        `- verdict: `,
        '',
      );
    });
  writeFileSync(samplePath, lines.join('\n'));
}
