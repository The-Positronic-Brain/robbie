import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The multi-tenant non-interference matrix (spec §8.4).
 *
 * This is the suite the whole architecture rests on. §1 puts "separación estricta entre
 * espacios" among the properties that survive from the original design, and §8.4 lists the
 * assertions verbatim; each one below names the clause it covers.
 *
 * These run against robbie_app — a non-owner role with NOBYPASSRLS — because that is what
 * brain-api connects as. Running them as the schema owner would pass while proving nothing:
 * an owner bypasses its own policies unless FORCE ROW LEVEL SECURITY is set.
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

let aliceEvidenceId: string;
let bobEvidenceId: string;

beforeAll(async () => {
  db = await startTestDatabase();

  // Seed one secret per tenant, as the owner, so the fixtures exist regardless of policy.
  const insert = async (org: string, space: string, title: string, body: string) => {
    const { rows } = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, content_hash, ingest_state)
       VALUES ($1,$2,'text',$3, encode(sha256($4::bytea),'hex'), 'available')
       RETURNING id`,
      [org, space, title, body],
    );
    const id = rows[0]!.id;
    await db.migratorPool.query(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,0,$4)`,
      [org, space, id, body],
    );
    return id;
  };

  aliceEvidenceId = await insert(
    alice.organizationId,
    SEED.alice.spaceId,
    'ALICE CONFIDENTIAL',
    'alice private acquisition memo',
  );
  bobEvidenceId = await insert(
    bob.organizationId,
    SEED.bob.spaceId,
    'BOB CONFIDENTIAL',
    'bob private acquisition memo',
  );
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('§8.4 — user A never retrieves ids, titles, embeddings or snippets of B', () => {
  it('sees only its own evidence on an unqualified select', async () => {
    const rows = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ title: string }>('SELECT title FROM evidence');
      return rows;
    });
    expect(rows.map((r) => r.title)).toEqual(['ALICE CONFIDENTIAL']);
  });

  it('returns nothing when addressing the other tenant row by its exact id', async () => {
    const rows = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query('SELECT id FROM evidence WHERE id = $1', [bobEvidenceId]);
      return rows;
    });
    // Knowing the UUID must confer nothing. This is the assertion that makes a leaked id
    // harmless rather than catastrophic.
    expect(rows).toHaveLength(0);
  });

  it('cannot read the other tenant segments, which carry content and embeddings', async () => {
    const rows = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ content: string }>(
        'SELECT content FROM document_segments',
      );
      return rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).not.toContain('bob');
  });

  it('cannot count the other tenant rows', async () => {
    // An aggregate is a classic side channel: it leaks existence without returning a row.
    const count = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM evidence',
      );
      return Number(rows[0]!.n);
    });
    expect(count).toBe(1);
  });
});

describe('§3.6 — no implicit search-everything', () => {
  it('returns nothing when no scope was requested', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      { ...alice, spaceIds: [] },
      async (client) => (await client.query('SELECT id FROM evidence')).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('returns nothing when no context at all was established', async () => {
    // A connection that forgot to set context must be inert, not privileged.
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT id FROM evidence');
      await client.query('COMMIT');
      expect(rows).toHaveLength(0);
    } finally {
      client.release();
    }
  });

  it('ignores a space the caller has no membership in, even when they request it', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      { ...alice, spaceIds: [SEED.alice.spaceId, SEED.bob.spaceId] },
      async (client) => (await client.query<{ title: string }>('SELECT title FROM evidence')).rows,
    );
    expect(rows.map((r) => r.title)).toEqual(['ALICE CONFIDENTIAL']);
  });

  it('yields nothing when the organization id is spoofed to another tenant', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      { userId: alice.userId, organizationId: bob.organizationId, spaceIds: [SEED.bob.spaceId] },
      async (client) => (await client.query('SELECT id FROM evidence')).rows,
    );
    expect(rows).toHaveLength(0);
  });
});

describe('§3.5 — every record belongs to exactly one space, permanently', () => {
  it('refuses an insert into a space the caller cannot write', async () => {
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query(
          `INSERT INTO evidence (organization_id, space_id, kind, title)
           VALUES ($1,$2,'text','INJECTED')`,
          [bob.organizationId, SEED.bob.spaceId],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('refuses to move an owned row into another tenant space', async () => {
    // Enforced by the WITH CHECK half of the UPDATE policy. Without it, a row could be
    // "donated" across the tenancy boundary by an update that passes the USING clause.
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query('UPDATE evidence SET space_id = $1, organization_id = $2 WHERE id = $3', [
          SEED.bob.spaceId,
          bob.organizationId,
          aliceEvidenceId,
        ]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('§19.2 — the audit trail is append-only', () => {
  it('permits inserts', async () => {
    await withTenantTransaction(db.appPool, alice, async (client) =>
      client.query(
        `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                    resource_type, resource_id, outcome)
         VALUES ($1,$2,'user',$3,'test.write','evidence',$4,'allowed')`,
        [alice.organizationId, SEED.alice.spaceId, alice.userId, aliceEvidenceId],
      ),
    );
    const n = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM audit_entries',
      );
      return Number(rows[0]!.n);
    });
    expect(n).toBeGreaterThan(0);
  });

  it('silently affects no rows on update, because no UPDATE policy exists', async () => {
    // With RLS enabled and no applicable policy, PostgreSQL denies by default. For UPDATE
    // that surfaces as zero rows matched rather than an error — the history cannot be edited.
    const affected = await withTenantTransaction(db.appPool, alice, async (client) => {
      const result = await client.query(`UPDATE audit_entries SET action = 'tampered'`);
      return result.rowCount;
    });
    expect(affected).toBe(0);
  });

  it('silently affects no rows on delete', async () => {
    const affected = await withTenantTransaction(db.appPool, alice, async (client) => {
      const result = await client.query('DELETE FROM audit_entries');
      return result.rowCount;
    });
    expect(affected).toBe(0);
  });
});

describe('§8.4 — bootstrap resolvers cannot be used to enumerate', () => {
  it('lists only the requested user organizations', async () => {
    const client = await db.appPool.connect();
    try {
      const { rows } = await client.query<{ slug: string }>(
        'SELECT slug FROM list_user_organizations($1)',
        [alice.userId],
      );
      expect(rows.map((r) => r.slug)).toEqual([SEED.alice.organizationSlug]);
    } finally {
      client.release();
    }
  });

  it('returns no spaces for an organization the user does not belong to', async () => {
    const client = await db.appPool.connect();
    try {
      const { rows } = await client.query('SELECT * FROM list_user_spaces($1, $2)', [
        alice.userId,
        bob.organizationId,
      ]);
      expect(rows).toHaveLength(0);
    } finally {
      client.release();
    }
  });

  it('does not resolve a device belonging to another user', async () => {
    const client = await db.appPool.connect();
    try {
      const { rows } = await client.query('SELECT * FROM resolve_user_device($1, $2)', [
        alice.userId,
        SEED.bob.deviceId,
      ]);
      expect(rows).toHaveLength(0);
    } finally {
      client.release();
    }
  });
});

describe('§2.5 / §15.3 — the worker is confined to the tenant of the job it leased', () => {
  it('cannot read evidence outside the leased job scope', async () => {
    const rows = await withTenantTransaction(
      db.workerPool,
      { userId: null, organizationId: alice.organizationId, spaceIds: [SEED.alice.spaceId] },
      async (client) => (await client.query<{ title: string }>('SELECT title FROM evidence')).rows,
    );
    expect(rows.map((r) => r.title)).toEqual(['ALICE CONFIDENTIAL']);
  });

  it('cannot write segments into another tenant space', async () => {
    await expect(
      withTenantTransaction(
        db.workerPool,
        { userId: null, organizationId: alice.organizationId, spaceIds: [SEED.alice.spaceId] },
        async (client) =>
          client.query(
            `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal,
                                            content)
             VALUES ($1,$2,$3,99,'injected')`,
            [bob.organizationId, SEED.bob.spaceId, bobEvidenceId],
          ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('cannot author evidence: it may describe evidence, never create it', async () => {
    await expect(
      withTenantTransaction(
        db.workerPool,
        { userId: null, organizationId: alice.organizationId, spaceIds: [SEED.alice.spaceId] },
        async (client) =>
          client.query(
            `INSERT INTO evidence (organization_id, space_id, kind, title)
             VALUES ($1,$2,'text','WORKER AUTHORED')`,
            [alice.organizationId, SEED.alice.spaceId],
          ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('§8.2 — the runtime roles cannot escape their own policies', () => {
  it('robbie_app and robbie_worker lack BYPASSRLS and SUPERUSER', async () => {
    const { rows } = await db.migratorPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles
       WHERE rolname IN ('robbie_app','robbie_worker') ORDER BY rolname`,
    );
    expect(rows).toHaveLength(2);
    for (const role of rows) {
      expect(role.rolsuper, `${role.rolname} must not be superuser`).toBe(false);
      expect(role.rolbypassrls, `${role.rolname} must not bypass RLS`).toBe(false);
    }
  });

  it('cannot disable row level security on a table it does not own', async () => {
    const client = await db.appPool.connect();
    try {
      await expect(
        client.query('ALTER TABLE evidence DISABLE ROW LEVEL SECURITY'),
      ).rejects.toThrow();
    } finally {
      client.release();
    }
  });

  it('cannot create a permissive policy of its own', async () => {
    const client = await db.appPool.connect();
    try {
      await expect(
        client.query('CREATE POLICY sneaky ON evidence FOR SELECT USING (true)'),
      ).rejects.toThrow();
    } finally {
      client.release();
    }
  });

  it('keeps FORCE row level security on every cognitive table', async () => {
    // Without FORCE, connecting as the owner would see everything. This asserts the flag is
    // actually set rather than merely intended.
    const { rows } = await db.migratorPool.query<{ relname: string; forced: boolean }>(
      `SELECT relname, relforcerowsecurity AS forced FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname IN ('evidence','document_segments','events','commands','audit_entries',
                         'objects','documents','evidence_versions','idempotency_keys')`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(9);
    for (const table of rows) {
      expect(table.forced, `${table.relname} must FORCE row level security`).toBe(true);
    }
  });
});
