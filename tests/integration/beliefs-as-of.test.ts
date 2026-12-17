import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  correctClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { getBeliefsAsOf } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Two clocks. "What did the system believe in March" is a different question from "what is
 * believed now", and `review_state` — a present fact — cannot answer it: a claim corrected
 * last week reads `superseded` today, and a filter on that would delete the very belief being
 * asked about.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload,
    },
    handler,
  );

/** The database's own clock, so test timestamps and `now()` in handlers agree. */
const dbNow = async (): Promise<string> => {
  const { rows } = await db.migratorPool.query<{ t: string }>(
    `SELECT clock_timestamp()::text AS t`,
  );
  await new Promise((r) => setTimeout(r, 15));
  return rows[0]!.t;
};

const statements = async (knownAt: string, validAt?: string) =>
  (await getBeliefsAsOf(db.appPool, ctx, { knownAt, ...(validAt ? { validAt } : {}) })).items
    .map((i) => i.statement as string)
    .sort();

let tBefore: string;
let tAccepted: string;
let tCorrected: string;
let tRetracted: string;

beforeAll(async () => {
  db = await startTestDatabase();
  tBefore = await dbNow();

  const proposed = await run('claim.propose', { statement: 'Budget is 50k.' }, proposeClaimHandler);
  const original = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId: original, userAssertion: true }, acceptClaimHandler);
  tAccepted = await dbNow();

  const corrected = await run(
    'claim.correct',
    { claimId: original, statement: 'Budget is 80k.', reason: 'Client raised it.' },
    correctClaimHandler,
  );
  const replacement = (corrected.result as { supersededBy: string }).supersededBy;
  tCorrected = await dbNow();

  await run(
    'claim.retract',
    { claimId: replacement, reason: 'The budget was withdrawn entirely.' },
    retractClaimHandler,
  );
  tRetracted = await dbNow();
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('beliefs as of a moment', () => {
  it('knows nothing before anything was recorded', async () => {
    expect(await statements(tBefore)).toEqual([]);
  });

  it('replays the original belief after it was accepted', async () => {
    expect(await statements(tAccepted)).toEqual(['Budget is 50k.']);
  });

  it('replays a superseded belief that today reads as superseded — and then the correction', async () => {
    // The point of the whole query: at tAccepted the old claim is believed even though its
    // present review_state is 'superseded'. After the correction the old one is gone and the
    // new one stands.
    expect(await statements(tAccepted)).toContain('Budget is 50k.');
    expect(await statements(tCorrected)).toEqual(['Budget is 80k.']);
  });

  it('stops believing a retracted claim only from the moment of retraction', async () => {
    expect(await statements(tCorrected)).toEqual(['Budget is 80k.']);
    expect(await statements(tRetracted)).toEqual([]);
  });

  it('says when the limit cut the answer short', async () => {
    const all = await getBeliefsAsOf(db.appPool, ctx, { knownAt: tAccepted });
    expect(all.truncated).toBe(false);
    const none = await getBeliefsAsOf(db.appPool, ctx, { knownAt: tAccepted, limit: 0 });
    expect(none.items).toEqual([]);
    expect(none.truncated, 'an empty page that hid a match must say so').toBe(true);
  });

  it('defaults to now', async () => {
    const out = await getBeliefsAsOf(db.appPool, ctx);
    expect(out.items).toEqual([]);
    expect(new Date(out.known_at).getTime()).toBeGreaterThan(new Date(tRetracted).getTime());
  });

  it('answers valid-time separately: known now, but not yet valid then', async () => {
    // The corrected-away claim's validity window ended at the correction, so asking about a
    // world-time after it, from a knowledge-time before it, returns nothing — the two clocks
    // are independent.
    expect(await statements(tAccepted, tCorrected)).toEqual([]);
  });
});

describe('which end of the list a limit keeps', () => {
  it('keeps the newest when asked, so recent claims are not the ones cut', async () => {
    for (const statement of ['First of three.', 'Second of three.', 'Third of three.']) {
      const proposed = await run('claim.propose', { statement }, proposeClaimHandler);
      const id = (proposed.result as { claimId: string }).claimId;
      await run('claim.accept', { claimId: id, userAssertion: true }, acceptClaimHandler);
      await dbNow();
    }

    const oldest = await getBeliefsAsOf(db.appPool, ctx, { limit: 2 });
    expect(oldest.items.map((i) => i.statement)).toEqual(['First of three.', 'Second of three.']);
    expect(oldest.truncated).toBe(true);

    const newest = await getBeliefsAsOf(db.appPool, ctx, { limit: 2, order: 'newest' });
    expect(newest.items.map((i) => i.statement)).toEqual(['Third of three.', 'Second of three.']);
    expect(newest.truncated).toBe(true);
    // Echoed, so a client reads which end was kept instead of guessing from timestamps.
    expect(oldest.order).toBe('oldest');
    expect(newest.order).toBe('newest');
  });
});
