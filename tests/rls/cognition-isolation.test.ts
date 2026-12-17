import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Isolation for the Fase 2 tables (spec §8.4).
 *
 * Every table added in migrations 0008–0009 is a new surface for the leak §8.4 forbids, and
 * some of them are worse than evidence: a claim statement is a distilled fact, and the
 * dependency graph reveals how someone reasons even if the statements themselves were hidden.
 *
 * This file also pins the agent authority model from migration 0011: an agent's access comes
 * from a grant naming it, never from the person who configured it (§7.5).
 */

let db: TestDatabase;

const alice = {
  userId: SEED.alice.userId,
  organizationId: SEED.alice.organizationId,
  spaceIds: [SEED.alice.spaceId],
};
const bob = {
  userId: SEED.bob.userId,
  organizationId: SEED.bob.organizationId,
  spaceIds: [SEED.bob.spaceId],
};

let aliceClaimId: string;
let bobClaimId: string;
let aliceMissionId: string;

beforeAll(async () => {
  db = await startTestDatabase();

  const seedTenant = async (org: string, space: string, label: string) => {
    const mission = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO missions (organization_id, space_id, title, objective, state)
       VALUES ($1,$2,$3,$4,'active') RETURNING id`,
      [org, space, `${label} mission`, `${label} objective`],
    );
    const missionId = mission.rows[0]!.id;

    const premise = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO claims (organization_id, space_id, mission_id, statement, review_state)
       VALUES ($1,$2,$3,$4,'accepted') RETURNING id`,
      [org, space, missionId, `${label} SECRET PREMISE`],
    );
    const premiseId = premise.rows[0]!.id;

    const derived = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO claims (organization_id, space_id, mission_id, statement, review_state)
       VALUES ($1,$2,$3,$4,'accepted') RETURNING id`,
      [org, space, missionId, `${label} DERIVED CLAIM`],
    );
    await db.migratorPool.query(
      `INSERT INTO claim_dependencies (organization_id, space_id, dependent_claim_id,
                                       depends_on_claim_id)
       VALUES ($1,$2,$3,$4)`,
      [org, space, derived.rows[0]!.id, premiseId],
    );
    const entity = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person',$3,$4) RETURNING id`,
      [org, space, `${label} PERSON`, `${label.toLowerCase()} person`],
    );
    await db.migratorPool.query(
      `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
       VALUES ($1,$2,$3,$4)`,
      [org, space, premiseId, entity.rows[0]!.id],
    );
    await db.migratorPool.query(
      `INSERT INTO open_loops (organization_id, space_id, mission_id, question)
       VALUES ($1,$2,$3,$4)`,
      [org, space, missionId, `${label} OPEN QUESTION`],
    );
    await db.migratorPool.query(
      `INSERT INTO decisions (organization_id, space_id, mission_id, title, statement)
       VALUES ($1,$2,$3,$4,$5)`,
      [org, space, missionId, `${label} decision`, `${label} DECISION STATEMENT`],
    );
    await db.migratorPool.query(
      `INSERT INTO observations (organization_id, space_id, content)
       VALUES ($1,$2,$3)`,
      [org, space, `${label} OBSERVATION`],
    );
    await db.migratorPool.query(
      `INSERT INTO outcomes (organization_id, space_id, mission_id, statement, result)
       VALUES ($1,$2,$3,$4,'success')`,
      [org, space, missionId, `${label} OUTCOME`],
    );
    await db.migratorPool.query(
      `INSERT INTO artifacts (organization_id, space_id, mission_id, name)
       VALUES ($1,$2,$3,$4)`,
      [org, space, missionId, `${label} ARTIFACT`],
    );
    return { missionId, premiseId };
  };

  const a = await seedTenant(alice.organizationId, SEED.alice.spaceId, 'ALICE');
  const b = await seedTenant(bob.organizationId, SEED.bob.spaceId, 'BOB');
  aliceClaimId = a.premiseId;
  aliceMissionId = a.missionId;
  bobClaimId = b.premiseId;
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('§8.4 — no cross-tenant reads of cognitive state', () => {
  const tables = [
    'claims',
    'missions',
    'open_loops',
    'decisions',
    'claim_dependencies',
    'entities',
    'claim_entities',
    'observations',
    'outcomes',
    'artifacts',
  ] as const;

  it.each(tables)('%s exposes no row belonging to another space', async (table) => {
    // Asserted directly rather than by comparing counts: a count comparison passes trivially
    // when a table happens to be empty, which is exactly when it proves nothing.
    const visible = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ space_id: string }>(`SELECT space_id FROM ${table}`);
      return rows.map((r) => r.space_id);
    });

    expect(visible.length, `${table} fixture should be non-empty`).toBeGreaterThan(0);
    expect(
      visible.every((id) => id === SEED.alice.spaceId),
      `${table} leaked a row from another space`,
    ).toBe(true);
  });

  it('never returns another tenant claim statement', async () => {
    const statements = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ statement: string }>('SELECT statement FROM claims');
      return rows.map((r) => r.statement);
    });
    expect(statements.some((s) => s.startsWith('ALICE'))).toBe(true);
    expect(statements.some((s) => s.startsWith('BOB'))).toBe(false);
  });

  it('returns nothing for another tenant claim addressed by exact id', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      alice,
      async (client) =>
        (await client.query('SELECT id FROM claims WHERE id = $1', [bobClaimId])).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('is symmetric — Bob cannot read Alice claim by exact id either', async () => {
    // Isolation that holds in only one direction is a bug waiting for the other tenant to
    // find it, so both directions are asserted rather than assumed by symmetry of the policy.
    const rows = await withTenantTransaction(
      db.appPool,
      bob,
      async (client) =>
        (await client.query('SELECT id FROM claims WHERE id = $1', [aliceClaimId])).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('hides the dependency graph, which leaks reasoning even without statements', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      alice,
      async (client) =>
        (await client.query('SELECT dependent_claim_id FROM claim_dependencies')).rows as {
          dependent_claim_id: string;
        }[],
    );
    const ids = rows.map((r) => r.dependent_claim_id);
    const bobDependents = await db.migratorPool.query<{ id: string }>(
      `SELECT dependent_claim_id AS id FROM claim_dependencies WHERE space_id = $1`,
      [SEED.bob.spaceId],
    );
    for (const bobRow of bobDependents.rows) {
      expect(ids).not.toContain(bobRow.id);
    }
  });

  it('forces row level security on the entity tables (0026)', async () => {
    const { rows } = await db.migratorPool.query<{ relname: string; forced: boolean }>(
      `SELECT relname, relforcerowsecurity AS forced FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname IN ('entities','claim_entities')`,
    );
    expect(rows).toHaveLength(2);
    for (const table of rows) {
      expect(table.forced, `${table.relname} must FORCE row level security`).toBe(true);
    }
  });

  it('refuses to link a claim to another tenant entity, even with both visible ids', async () => {
    const bobEntity = await db.migratorPool.query<{ id: string }>(
      `SELECT id FROM entities WHERE space_id = $1 LIMIT 1`,
      [SEED.bob.spaceId],
    );
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query(
          `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
           VALUES ($1,$2,$3,$4)`,
          [alice.organizationId, SEED.alice.spaceId, aliceClaimId, bobEntity.rows[0]!.id],
        ),
      ),
    ).rejects.toThrow(/not visible|share one space/);
  });

  it('refuses to write a claim into another tenant space', async () => {
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query(
          `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'INJECTED')`,
          [bob.organizationId, SEED.bob.spaceId],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('refuses to move a mission into another tenant space', async () => {
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query('UPDATE missions SET space_id = $1, organization_id = $2 WHERE id = $3', [
          SEED.bob.spaceId,
          bob.organizationId,
          aliceMissionId,
        ]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('cannot flag another tenant claim for review', async () => {
    // The retraction cascade issues exactly this UPDATE, so a cascade must not be able to
    // reach across the tenancy boundary.
    const affected = await withTenantTransaction(db.appPool, alice, async (client) => {
      const result = await client.query(
        `UPDATE claims SET needs_review_since = now() WHERE id = $1`,
        [bobClaimId],
      );
      return result.rowCount;
    });
    expect(affected).toBe(0);
  });
});

describe('§7.5 — an agent acts on its own grant, never on a human session', () => {
  const agentCtx = {
    userId: null,
    organizationId: SEED.alice.organizationId,
    spaceIds: [SEED.alice.spaceId],
    servicePrincipalId: SEED.alice.servicePrincipalId,
  };

  it('can write in a space it holds a grant for', async () => {
    const id = await withTenantTransaction(db.appPool, agentCtx, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO claims (organization_id, space_id, statement, source_type, created_by_sp)
         VALUES ($1,$2,'Agent proposal','model',$3) RETURNING id`,
        [SEED.alice.organizationId, SEED.alice.spaceId, SEED.alice.servicePrincipalId],
      );
      return rows[0]!.id;
    });
    expect(id).toBeTruthy();
  });

  it('cannot write in another tenant space', async () => {
    await expect(
      withTenantTransaction(
        db.appPool,
        { ...agentCtx, organizationId: SEED.bob.organizationId, spaceIds: [SEED.bob.spaceId] },
        async (client) =>
          client.query(
            `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'x')`,
            [SEED.bob.organizationId, SEED.bob.spaceId],
          ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('goes inert the moment its grant is revoked', async () => {
    // The grant is the whole of an agent's authority, so revoking it must be sufficient —
    // no policy change, no redeploy.
    await db.migratorPool.query(
      `UPDATE grants SET revoked_at = now()
       WHERE subject_type = 'service_principal' AND subject_id = $1`,
      [SEED.alice.servicePrincipalId],
    );
    try {
      await expect(
        withTenantTransaction(db.appPool, agentCtx, async (client) =>
          client.query(
            `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'after revoke')`,
            [SEED.alice.organizationId, SEED.alice.spaceId],
          ),
        ),
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await db.migratorPool.query(
        `UPDATE grants SET revoked_at = NULL
         WHERE subject_type = 'service_principal' AND subject_id = $1`,
        [SEED.alice.servicePrincipalId],
      );
    }
  });

  it('does not inherit the permissions of the user who configured it', async () => {
    // An agent with no grant of its own sees nothing, even in a space its owner can read.
    await db.migratorPool.query(
      `UPDATE grants SET revoked_at = now()
       WHERE subject_type = 'service_principal' AND subject_id = $1`,
      [SEED.alice.servicePrincipalId],
    );
    try {
      const rows = await withTenantTransaction(
        db.appPool,
        agentCtx,
        async (client) => (await client.query('SELECT id FROM claims')).rows,
      );
      expect(rows).toHaveLength(0);
    } finally {
      await db.migratorPool.query(
        `UPDATE grants SET revoked_at = NULL
         WHERE subject_type = 'service_principal' AND subject_id = $1`,
        [SEED.alice.servicePrincipalId],
      );
    }
  });
});

describe('every tenant table forces row level security', () => {
  it('leaves no cognitive table unprotected', async () => {
    // A table added without policies is invisible (deny by default); a table left out of the
    // RLS migration entirely has NO protection. This catches the second case.
    const { rows } = await db.migratorPool.query<{ relname: string }>(
      `SELECT relname FROM pg_class
       WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
         AND relname NOT IN (
           -- Bookkeeping, owned by the migration runner.
           'schema_migrations',
           -- Tenancy tables: ENABLE but not FORCE, so the SECURITY DEFINER permission
           -- function can resolve memberships without recursing through its own policies
           -- (see migration 0005). The runtime roles are not their owner, so they remain
           -- fully constrained.
           'users','auth_identities','organizations','organization_memberships','teams',
           'team_memberships','spaces','space_memberships','devices','service_principals',
           'grants',
           -- Installation configuration, not tenant data, and with no tenancy column to
           -- write a policy against. Protected by GRANTs instead: the runtime roles may
           -- SELECT and may not write (migration 0014), because a tenant that could add a
           -- model endpoint could point inference at a host it controls.
           'model_endpoints','prompt_templates'
         )
         AND NOT relforcerowsecurity
       ORDER BY relname`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });
});
