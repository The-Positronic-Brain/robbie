import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SEED } from '@robbie-brain/db';
import { parseLocomo, renderSession, goldTurns } from '../../evals/replay/locomo.js';
import {
  aggregate,
  embedderFromEnv,
  endpointCrossEncoder,
  evaluateConversation,
  format,
  replayConversation,
  type QuestionResult,
  type Row,
} from '../../evals/replay/harness.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * LoCoMo replay. Opt-in: `ROBBIE_LOCOMO=/path/to/locomo10.json pnpm bench:locomo`. The dataset
 * is not vendored. `ROBBIE_LOCOMO_CONVERSATIONS=2` limits it for a quick run;
 * `ROBBIE_BENCH_OUT=path` writes the rows as JSON.
 */

const path = process.env.ROBBIE_LOCOMO;
const enabled = Boolean(path && existsSync(path));

let db: TestDatabase;
let rows: Row[] = [];

beforeAll(async () => {
  if (!enabled) return;
  db = await startTestDatabase();
  const embedder = embedderFromEnv();
  const who = { ...SEED.alice, spaceId: SEED.alice.spaceId };
  const limit = Number(process.env.ROBBIE_LOCOMO_CONVERSATIONS ?? '10');
  const conversations = parseLocomo(JSON.parse(readFileSync(path!, 'utf8'))).slice(0, limit);

  const ceEndpoint = process.env.ROBBIE_CE_ENDPOINT;
  const crossEncoder = ceEndpoint ? endpointCrossEncoder(ceEndpoint) : undefined;
  const ceWeights = (process.env.ROBBIE_CE_SWEEP ?? '1').split(',').map(Number);
  const ceDepth = process.env.ROBBIE_CE_DEPTH ? Number(process.env.ROBBIE_CE_DEPTH) : 20;

  const all: QuestionResult[] = [];
  for (const conversation of conversations) {
    // One conversation at a time, as LoCoMo specifies: questions are asked of their own
    // conversation's memory, not of the other nine as distractors.
    await db.migratorPool.query('DELETE FROM evidence');
    const replayed = await replayConversation(db.appPool, who, conversation, embedder);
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
    // `ROBBIE_CE_ENDPOINT` + `ROBBIE_CE_SWEEP=1,1000`: one `hybrid+ce@<weight>` row per weight.
    if (crossEncoder) {
      for (const weight of ceWeights) {
        const scored = await evaluateConversation(
          db.appPool,
          who,
          conversation,
          replayed,
          ['hybrid'],
          10,
          embedder,
          undefined,
          { crossEncoder, crossEncoderWeight: weight, crossEncoderDepth: ceDepth },
        );
        all.push(
          ...scored.map((r) => ({
            ...r,
            strategy: `hybrid+ce@${weight}` as QuestionResult['strategy'],
          })),
        );
      }
    }
  }
  rows = aggregate(all);
  console.log(`\nLoCoMo: ${conversations.length} conversation(s)\n` + format(rows));
  if (process.env.ROBBIE_BENCH_OUT)
    writeFileSync(process.env.ROBBIE_BENCH_OUT, JSON.stringify(rows, null, 2));
}, 3_600_000);

afterAll(async () => {
  await db?.stop();
});

describe('LoCoMo loader', () => {
  const sample = [
    {
      sample_id: 's1',
      conversation: {
        speaker_a: 'A',
        speaker_b: 'B',
        session_1_date_time: '1:00 pm on 8 May, 2023',
        session_1: [
          { speaker: 'A', dia_id: 'D1:1', text: 'Hello there.' },
          { speaker: 'B', dia_id: 'D1:2', text: 'Hi, how are you?' },
        ],
        session_2_date_time: '2:00 pm on 9 May, 2023',
        session_2: [{ speaker: 'A', dia_id: 'D2:1', text: 'Back again.' }],
      },
      qa: [
        { question: 'Who greeted?', answer: 'A', evidence: ['D1:1'], category: 4 },
        { question: 'Unanswerable?', evidence: [], category: 5 },
        { question: 'Both?', answer: 'x', evidence: ['D1:1; D2:1'], category: 1 },
      ],
    },
  ];

  it('reads sessions in order and drops unanswerable questions', () => {
    const [c] = parseLocomo(sample);
    expect(c!.sessions.map((s) => s.id)).toEqual(['D1', 'D2']);
    expect(c!.questions).toHaveLength(2);
  });

  it('maps every turn to the exact characters it occupies in the captured text', () => {
    const [c] = parseLocomo(sample);
    const { text, ranges } = renderSession(c!.sessions[0]!);
    const second = ranges.find((r) => r.diaId === 'D1:2')!;
    expect(text.slice(second.start, second.end)).toBe('B: Hi, how are you?');
  });

  it('splits evidence ids packed into one string', () => {
    const [c] = parseLocomo(sample);
    expect(goldTurns(c!.questions[1]!)).toEqual(['D1:1', 'D2:1']);
  });
});

describe.skipIf(!enabled)('LoCoMo replay through the production pipeline', () => {
  it('finds the gold session far more often than chance', () => {
    const hybrid = rows.find((r) => r.group === 'all' && r.strategy === 'hybrid')!;
    // Chance for top-10 over ~19-35 sessions is roughly 30–50%; a working pipeline is well above.
    expect(hybrid.sessionR10).toBeGreaterThan(0.6);
  });
});
