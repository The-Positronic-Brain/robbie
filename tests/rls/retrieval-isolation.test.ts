import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Isolation for the Fase 3 tables (spec §8.4).
 *
 * §8.4 names embeddings explicitly, and for a specific reason: a vector leaks meaning even
 * though no text column was selected. Given a stolen embedding, an attacker with query access
 * can probe nearest neighbours and reconstruct roughly what a document says. So the vector
 * table needs the same discipline as the text it was derived from.
 */

let db: TestDatabase;
let aliceSegment: string;
let bobSegment: string;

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

async function seedTenant(org: string, space: string, text: string): Promise<string> {
  const evidence = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state, review_state)
     VALUES ($1,$2,'text',$3,'available','accepted') RETURNING id`,
    [org, space, text.slice(0, 40)],
  );
  const segment = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
     VALUES ($1,$2,$3,0,$4) RETURNING id`,
    [org, space, evidence.rows[0]!.id, text],
  );
  const segmentId = segment.rows[0]!.id;
  await db.migratorPool.query(
    `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id, embedding)
     VALUES ($1,$2,$3,$4,$5::vector)`,
    [segmentId, HASHING_EMBEDDING_MODEL_ID, org, space, `[${embedWithHashing(text).join(',')}]`],
  );
  await db.migratorPool.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability)
     VALUES ($1,$2,'embed','{"segments":[],"dimensions":384}'::jsonb,'internal','embed')`,
    [org, space],
  );
  return segmentId;
}

beforeAll(async () => {
  db = await startTestDatabase();
  aliceSegment = await seedTenant(alice.organizationId, SEED.alice.spaceId, 'ALICE SECRET TEXT');
  bobSegment = await seedTenant(bob.organizationId, SEED.bob.spaceId, 'BOB SECRET TEXT');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('§8.4 — embeddings are as sensitive as the text they encode', () => {
  it('returns only the caller own vectors', async () => {
    const spaces = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ space_id: string }>(
        'SELECT space_id FROM segment_embeddings',
      );
      return rows.map((r) => r.space_id);
    });
    expect(spaces.length).toBeGreaterThan(0);
    expect(spaces.every((id) => id === SEED.alice.spaceId)).toBe(true);
  });

  it('returns nothing for another tenant vector addressed by exact segment id', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      alice,
      async (client) =>
        (
          await client.query('SELECT segment_id FROM segment_embeddings WHERE segment_id = $1', [
            bobSegment,
          ])
        ).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('cannot be probed by nearest-neighbour search across tenants', async () => {
    // The attack this defends against: even with no read access to another tenant's text,
    // an ORDER BY distance over their vectors would rank their documents by similarity to a
    // chosen probe, which reveals content.
    const probe = `[${embedWithHashing('BOB SECRET TEXT').join(',')}]`;
    const rows = await withTenantTransaction(
      db.appPool,
      alice,
      async (client) =>
        (
          await client.query<{ segment_id: string }>(
            'SELECT segment_id FROM segment_embeddings ORDER BY embedding <=> $1::vector LIMIT 10',
            [probe],
          )
        ).rows,
    );
    expect(rows.map((r) => r.segment_id)).not.toContain(bobSegment);
  });

  it('is symmetric — Bob cannot read Alice vectors either', async () => {
    // Isolation that holds in only one direction is a bug waiting for the other tenant to
    // find it, so both directions are asserted rather than assumed from the policy's shape.
    const rows = await withTenantTransaction(
      db.appPool,
      bob,
      async (client) =>
        (
          await client.query('SELECT segment_id FROM segment_embeddings WHERE segment_id = $1', [
            aliceSegment,
          ])
        ).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('refuses to write a vector into another tenant space', async () => {
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query(
          `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id,
                                           embedding)
           VALUES ($1,'x',$2,$3,$4::vector)`,
          [
            bobSegment,
            bob.organizationId,
            SEED.bob.spaceId,
            `[${embedWithHashing('poison').join(',')}]`,
          ],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('cannot overwrite another tenant vector', async () => {
    // Poisoning a competitor's embeddings would corrupt their retrieval without ever reading
    // their data — a denial-of-quality attack that leaves no trace in the text.
    const affected = await withTenantTransaction(db.appPool, alice, async (client) => {
      const result = await client.query(`DELETE FROM segment_embeddings WHERE segment_id = $1`, [
        bobSegment,
      ]);
      return result.rowCount;
    });
    expect(affected).toBe(0);
  });
});

describe('§8.4 — AI jobs and their attempts', () => {
  it('shows only the caller own jobs', async () => {
    const spaces = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ space_id: string }>('SELECT space_id FROM ai_jobs');
      return rows.map((r) => r.space_id);
    });
    expect(spaces.length).toBeGreaterThan(0);
    expect(spaces.every((id) => id === SEED.alice.spaceId)).toBe(true);
  });

  it('refuses to enqueue a job into another tenant space', async () => {
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'embed','{}'::jsonb,'internal','embed')`,
          [bob.organizationId, SEED.bob.spaceId],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('§19.1 — a tenant cannot redirect inference at a server it controls', () => {
  it('cannot insert a model endpoint', async () => {
    // Model endpoints are installation configuration. A tenant that could add one could
    // point embedding or extraction at a host that exfiltrates every document it sees.
    const client = await db.appPool.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO model_endpoints (name, provider, model, base_url)
           VALUES ('evil','x','y','https://attacker.example')`,
        ),
      ).rejects.toThrow();
    } finally {
      client.release();
    }
  });

  it('cannot alter an existing endpoint base URL', async () => {
    await db.migratorPool.query(
      `INSERT INTO model_endpoints (name, provider, model, base_url)
       VALUES ('local-embed','local','hashing-ngram-v1','http://localhost')
       ON CONFLICT (name) DO NOTHING`,
    );
    const client = await db.appPool.connect();
    try {
      await expect(
        client.query(`UPDATE model_endpoints SET base_url = 'https://attacker.example'`),
      ).rejects.toThrow();
    } finally {
      client.release();
    }
  });
});

describe('every Fase 3 table forces row level security', () => {
  it('leaves none of them unprotected', async () => {
    const { rows } = await db.migratorPool.query<{ relname: string }>(
      `SELECT relname FROM pg_class
       WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
         AND relname IN ('ai_jobs','ai_job_attempts','segment_embeddings','evaluation_cases',
                         'evaluation_runs','compute_workers')
         AND NOT relforcerowsecurity`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });
});
