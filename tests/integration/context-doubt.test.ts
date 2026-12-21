import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  createMissionHandler,
  transitionMissionHandler,
} from '../../services/brain-api/src/modules/missions/application/handlers.js';
import {
  acceptClaimHandler,
  retractClaimHandler,
  proposeClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { compileContext } from '../../services/brain-api/src/modules/context/application/compiler.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

let db: TestDatabase;
let missionId: string;

const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG };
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

async function acceptedClaim(
  statement: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const proposed = await run(
    'claim.propose',
    { statement, missionId, ...extra },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

const compile = (overrides: Record<string, unknown> = {}) =>
  compileContext(db.appPool, ctx, {
    mission_id: missionId,
    space_ids: [SPACE],
    consumer: { type: 'codex', model: 'gpt-5' },
    ...overrides,
  } as never);

/**
 * ADR 0014 addendum (2026-12-21): a constraint or procedure flagged by a retraction must not
 * reach an agent as a settled instruction, and a budget cut must say whether contested items
 * were among what was dropped.
 */
let premise: string;

beforeAll(async () => {
  db = await startTestDatabase();
  const mission = await run(
    'mission.create',
    { title: 'Halcyon rollout', objective: 'Ship the rollout', definitionOfDone: 'Signed off' },
    createMissionHandler,
  );
  missionId = (mission.result as { missionId: string }).missionId;
  await run('mission.transition', { missionId, toState: 'active' }, transitionMissionHandler);

  premise = await acceptedClaim('The rollout runs on a single host.');
  await acceptedClaim('Never exceed one Compose file.', {
    claimType: 'constraint',
    dependsOn: [premise],
  });
  await acceptedClaim('Deploy by copying the Compose file to the host.', {
    claimType: 'procedure',
    dependsOn: [premise],
  });
  await acceptedClaim('Keep logs for thirty days.', { claimType: 'constraint' });
  await acceptedClaim('Run the nightly backup script.', { claimType: 'procedure' });
  await acceptedClaim('The rollout owner is Ines.', { dependsOn: [premise] });

  await run(
    'claim.retract',
    { claimId: premise, reason: 'The rollout now spans two hosts.' },
    retractClaimHandler,
  );
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('flagged constraints and procedures', () => {
  it('moves them out of the settled lists in the JSON pack, keeping the reason', async () => {
    const ir = (await compile()).context!;
    expect(ir.constraints).toEqual(['Keep logs for thirty days.']);
    expect(ir.relevant_procedures.map((p) => p.statement)).toEqual([
      'Run the nightly backup script.',
    ]);
    expect(ir.constraints_in_doubt).toHaveLength(1);
    expect(ir.constraints_in_doubt![0]!.statement).toBe('Never exceed one Compose file.');
    expect(ir.constraints_in_doubt![0]!.needs_review_reason).toBeTruthy();
    expect(ir.procedures_in_doubt).toHaveLength(1);
    expect(ir.procedures_in_doubt![0]!.statement).toContain('copying the Compose file');
  });

  it('renders them under an in-doubt heading, not as ordinary instructions', async () => {
    const md = (await compile({ format: 'markdown' })).rendered as string;
    const constraintsAt = md.indexOf('## Constraints\n');
    const proceduresAt = md.indexOf('## Procedures\n');
    expect(md.slice(constraintsAt, md.indexOf('\n## ', constraintsAt + 5))).not.toContain(
      'Never exceed one Compose file.',
    );
    expect(md.slice(proceduresAt, md.indexOf('\n## ', proceduresAt + 5))).not.toContain(
      'copying the Compose file',
    );
    const cAt = md.indexOf('## Constraints in doubt');
    const pAt = md.indexOf('## Procedures in doubt');
    expect(cAt).toBeGreaterThan(-1);
    expect(pAt).toBeGreaterThan(-1);
    expect(md.lastIndexOf('Never exceed one Compose file.')).toBeGreaterThan(cAt);
    expect(md.lastIndexOf('copying the Compose file')).toBeGreaterThan(pAt);
    expect(md).toContain('Needs review');
    // Unflagged ones render as before.
    expect(md.slice(constraintsAt, md.indexOf('\n## ', constraintsAt + 5))).toContain(
      'Keep logs for thirty days.',
    );
    expect(md.slice(proceduresAt, md.indexOf('\n## ', proceduresAt + 5))).toContain(
      'Run the nightly backup script.',
    );
  });

  it('omits the in-doubt sections when nothing is flagged', async () => {
    const other = await run(
      'mission.create',
      { title: 'Clean mission', objective: 'Nothing flagged', definitionOfDone: 'Done' },
      createMissionHandler,
    );
    const id = (other.result as { missionId: string }).missionId;
    const md = (await compile({ mission_id: id, format: 'markdown' })).rendered as string;
    expect(md).not.toContain('in doubt');
  });
});

describe('budget truncation of contested items', () => {
  it('reports how many contested items were omitted', async () => {
    const pack = await compile({ budgets: { max_tokens: 500 } });
    const dropped = pack.truncated_sections;
    const flaggedBySection: Record<string, number> = {
      constraints: 1,
      relevant_procedures: 1,
      // Constraints and procedures are also claims, so the flagged claim section holds all three.
      verified_claims: 3,
    };
    const expected = Object.fromEntries(
      dropped.filter((s) => flaggedBySection[s]).map((s) => [s, flaggedBySection[s]]),
    );
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    expect(pack.omitted_contested).toEqual(expected);
  });

  it('says so in Markdown, and says "no contested" when none were omitted', async () => {
    const md = (await compile({ format: 'markdown', budgets: { max_tokens: 500 } }))
      .rendered as string;
    expect(md).toContain('Contested (review-flagged) items omitted');
    const roomy = (await compile({ format: 'markdown' })).rendered as string;
    expect(roomy).not.toContain('items omitted');
  });
});
