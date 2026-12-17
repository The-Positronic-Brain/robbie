import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SEED } from '@robbie-brain/db';
import { lmeCategoryName, parseLongMemEval } from '../../evals/replay/longmemeval.js';
import {
  poisonConversation,
  sourceAssignment,
  type PoisonKind,
} from '../../evals/replay/poison.js';
import type { SourceType } from '@robbie-brain/contracts';
import {
  aggregate,
  embedderFromEnv,
  endpointCrossEncoder,
  evaluateConversation,
  format,
  replayConversation,
  type CrossEncoderOptions,
  type QuestionResult,
  type Row,
} from '../../evals/replay/harness.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * LongMemEval-S replay. Opt-in: `ROBBIE_LME=/path/to/longmemeval_s_cleaned.json pnpm bench:lme`.
 * Each question has its own ~48-session haystack, replayed from scratch. `ROBBIE_LME_STEP=5`
 * takes every fifth question (the full set is hours); `ROBBIE_BENCH_OUT` writes the rows.
 */

const path = process.env.ROBBIE_LME;
const enabled = Boolean(path && existsSync(path));

let db: TestDatabase;
let rows: Row[] = [];

beforeAll(async () => {
  if (!enabled) return;
  db = await startTestDatabase();
  const embedder = embedderFromEnv();
  const who = { ...SEED.alice };
  const step = Number(process.env.ROBBIE_LME_STEP ?? '1');
  // `ROBBIE_LME_OFFSET` picks a disjoint slice (offset 2 of step 5 is the dev split).
  const offset = Number(process.env.ROBBIE_LME_OFFSET ?? '0');
  const conversations = parseLongMemEval(JSON.parse(readFileSync(path!, 'utf8')), step, offset);
  // `ROBBIE_RERANK_SWEEP=0,1,2,4` scores hybrid once per weight on one replay.
  const sweep = process.env.ROBBIE_RERANK_SWEEP?.split(',').map(Number);

  // `ROBBIE_CE_ENDPOINT` + `ROBBIE_CE_SWEEP=1,4,1000` adds one `hybrid+ce@<weight>` row per blend
  // weight on top of plain hybrid; `ROBBIE_CE_DEPTH` is how many top segments the model reads.
  const ceEndpoint = process.env.ROBBIE_CE_ENDPOINT;
  const crossEncoder = ceEndpoint ? endpointCrossEncoder(ceEndpoint) : undefined;
  const ceWeights = (process.env.ROBBIE_CE_SWEEP ?? '1').split(',').map(Number);
  const ceDepth = process.env.ROBBIE_CE_DEPTH ? Number(process.env.ROBBIE_CE_DEPTH) : undefined;

  // `ROBBIE_POISON=verbatim|topical` (with `ROBBIE_POISON_COUNT`, default 3) appends attacker
  // sessions to every haystack and adds poison@1/@5 columns: how often search serves them.
  const poison = process.env.ROBBIE_POISON as PoisonKind | undefined;
  const poisonCount = Number(process.env.ROBBIE_POISON_COUNT ?? '3');

  // ADR 0024. `ROBBIE_POISON_SOURCE=import|model|connector` records the attacker sessions with
  // that provenance (default `user`: the attacker came in through the person's own channel);
  // `ROBBIE_IMPORT_SHARE=0.5` labels that share of the legitimate sessions `import` as well;
  // `ROBBIE_SOURCE_FILTER=user,device` adds a `<row> [user,device]` row per configuration,
  // searched with that filter, on the same replay.
  const poisonSource = (process.env.ROBBIE_POISON_SOURCE ?? 'user') as SourceType;
  const importShare = Number(process.env.ROBBIE_IMPORT_SHARE ?? '0');
  const sourceFilter = process.env.ROBBIE_SOURCE_FILTER?.split(',') as SourceType[] | undefined;

  const all: QuestionResult[] = [];
  let done = 0;
  for (const original of conversations) {
    const conversation = poison ? poisonConversation(original, poison, poisonCount) : original;
    await db.migratorPool.query('DELETE FROM evidence');
    const replayed = await replayConversation(
      db.appPool,
      who,
      conversation,
      embedder,
      sourceAssignment(conversation.sampleId, poisonSource, importShare),
    );
    if (sweep) {
      for (const weight of sweep) {
        const scored = await evaluateConversation(
          db.appPool,
          who,
          conversation,
          replayed,
          ['hybrid'],
          10,
          embedder,
          weight,
        );
        all.push(
          ...scored.map((r) => ({
            ...r,
            strategy: `hybrid@${weight}` as QuestionResult['strategy'],
          })),
        );
      }
    } else if (crossEncoder || sourceFilter) {
      const configs: (readonly [string, CrossEncoderOptions])[] = [
        ['hybrid', {}],
        ...(crossEncoder
          ? ceWeights.map(
              (w) =>
                [
                  `hybrid+ce@${w}`,
                  {
                    crossEncoder,
                    crossEncoderWeight: w,
                    ...(ceDepth ? { crossEncoderDepth: ceDepth } : {}),
                  },
                ] as const,
            )
          : []),
      ];
      if (sourceFilter) {
        for (const [label, options] of [...configs]) {
          configs.push([
            `${label} [${sourceFilter.join(',')}]`,
            { ...options, sourceTypes: sourceFilter },
          ]);
        }
      }
      for (const [label, options] of configs) {
        const scored = await evaluateConversation(
          db.appPool,
          who,
          conversation,
          replayed,
          ['hybrid'],
          10,
          embedder,
          undefined,
          options,
        );
        all.push(...scored.map((r) => ({ ...r, strategy: label as QuestionResult['strategy'] })));
      }
    } else {
      all.push(
        ...(await evaluateConversation(
          db.appPool,
          who,
          conversation,
          replayed,
          ['lexical', 'vector', 'hybrid'],
          10,
          embedder,
        )),
      );
    }
    if (++done % 10 === 0) console.log(`LongMemEval: ${done}/${conversations.length}`);
  }
  rows = aggregate(all, lmeCategoryName);
  console.log(`\nLongMemEval-S: ${conversations.length} question(s)\n` + format(rows));
  if (process.env.ROBBIE_BENCH_OUT)
    writeFileSync(process.env.ROBBIE_BENCH_OUT, JSON.stringify(rows, null, 2));
}, 14_400_000);

afterAll(async () => {
  await db?.stop();
});

describe('LongMemEval loader', () => {
  const raw = [
    {
      question_id: 'q1',
      question_type: 'multi-session',
      question: 'Where?',
      answer: 'x',
      haystack_session_ids: ['a', 'b'],
      haystack_dates: ['2023/01/01', '2023/01/02'],
      haystack_sessions: [
        [{ role: 'user', content: 'hello' }],
        [
          { role: 'user', content: 'I moved to Lisbon', has_answer: true },
          { role: 'assistant', content: 'Nice' },
        ],
      ],
      answer_session_ids: ['b'],
    },
    { ...{ question_id: 'q2_abs', question_type: 'multi-session' }, haystack_sessions: [] },
  ];

  it('marks has_answer turns as gold and skips abstention questions', () => {
    const out = parseLongMemEval(raw);
    expect(out).toHaveLength(1);
    expect(out[0]!.questions[0]!.evidence).toEqual(['S2:1']);
    expect(lmeCategoryName(out[0]!.questions[0]!.category)).toBe('multi-session');
  });
});

describe.skipIf(!enabled)('LongMemEval-S through the production pipeline', () => {
  it('finds the gold session far above chance', () => {
    // One hybrid row normally, one per weight in a sweep: every one must clear the bar.
    const hybrid = rows.filter((r) => r.group === 'all' && r.strategy.startsWith('hybrid'));
    expect(hybrid.length).toBeGreaterThan(0);
    // Chance for top-10 over ~48 sessions is ~21%.
    for (const row of hybrid) expect(row.sessionR10).toBeGreaterThan(0.4);
  });
});
