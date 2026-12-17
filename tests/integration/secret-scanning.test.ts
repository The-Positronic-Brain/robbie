import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Migration 0023, spec §11.4. A pasted API key must not reach an embedding worker, and a
 * document that contains one must be classified so §15.2 routing keeps it off cloud endpoints.
 * Tested through the real indexing handler, because "the scanner works" is not the property —
 * "what leaves in the job payload is redacted" is.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const tenant = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

// Assembled at runtime so the repository never contains a string that looks like a live key.
const AWS = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const GITHUB = ['ghp_', 'a'.repeat(36)].join('');
const ANTHROPIC = ['sk-ant-', 'api03-', 'x'.repeat(30)].join('');

async function capture(text: string): Promise<string> {
  return withTenantTransaction(db.appPool, tenant, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text','note','stored') RETURNING id`,
      [ORG, SPACE],
    );
    const evidenceId = ev.rows[0]!.id;
    // The capture command normally creates this; the indexing handler reads it for its event.
    await client.query(
      `INSERT INTO aggregate_versions (organization_id, aggregate_type, aggregate_id, version)
       VALUES ($1,'evidence',$2,1)`,
      [ORG, evidenceId],
    );
    await client.query(
      `INSERT INTO evidence_versions (evidence_id, version, text_content) VALUES ($1,1,$2)`,
      [evidenceId, text],
    );
    await captureIndexHandler(client, {
      id: crypto.randomUUID(),
      organizationId: ORG,
      spaceId: SPACE,
      jobType: 'capture.index',
      payload: { evidence_id: evidenceId },
      attempts: 0,
      maxAttempts: 3,
      traceId: null,
    });
    return evidenceId;
  });
}

beforeAll(async () => {
  db = await startTestDatabase();
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

const jobTextFor = async (evidenceId: string) => {
  const { rows } = await db.migratorPool.query<{ text: string; sensitivity: string }>(
    `SELECT s.value ->> 'text' AS text, j.sensitivity
     FROM ai_jobs j, jsonb_array_elements(j.payload -> 'segments') s(value)
     WHERE j.job_type = 'embed'
       AND (s.value ->> 'segment_id')::uuid IN
           (SELECT id FROM document_segments WHERE evidence_id = $1)`,
    [evidenceId],
  );
  return rows;
};

describe('§11.4 — secrets never reach an AI job', () => {
  it('redacts keys from the text sent to the embedding worker', async () => {
    const id = await capture(
      `Deploy notes.\n\nUse ${AWS} for S3, the token ${GITHUB} for CI, and ${ANTHROPIC} for the agent.`,
    );
    const jobs = await jobTextFor(id);
    expect(jobs.length).toBeGreaterThan(0);
    const sent = jobs.map((j) => j.text).join('\n');
    expect(sent).not.toContain(AWS);
    expect(sent).not.toContain(GITHUB);
    expect(sent).not.toContain(ANTHROPIC);
    expect(sent).toContain('[REDACTED:aws_access_key]');
    expect(sent).toContain('Deploy notes.');
  });

  it('keeps the original in the evidence — redaction is for egress, not for history', async () => {
    const id = await capture(`Key is ${AWS}.`);
    const { rows } = await db.migratorPool.query<{ content: string; secret_kinds: string[] }>(
      `SELECT content, secret_kinds FROM document_segments WHERE evidence_id = $1`,
      [id],
    );
    expect(rows[0]!.content).toContain(AWS);
    expect(rows[0]!.secret_kinds).toEqual(['aws_access_key']);
  });

  it('classifies the evidence and the job as secret, so routing keeps them off cloud', async () => {
    const id = await capture(`password = correct-horse-battery`);
    const ev = await db.migratorPool.query<{ sensitivity: string }>(
      `SELECT sensitivity FROM evidence WHERE id = $1`,
      [id],
    );
    expect(ev.rows[0]!.sensitivity).toBe('secret');
    const jobs = await jobTextFor(id);
    expect(jobs.every((j) => j.sensitivity === 'secret')).toBe(true);
    expect(jobs.map((j) => j.text).join()).not.toContain('correct-horse-battery');
  });

  it('redacts only the password in a credential URL', async () => {
    const id = await capture('Connect with postgres://robbie:hunter2hunter2@db.internal:5432/app.');
    const sent = (await jobTextFor(id)).map((j) => j.text).join();
    expect(sent).toContain('postgres://robbie:[REDACTED:credential_url]@db.internal');
    expect(sent).not.toContain('hunter2hunter2');
  });

  it('leaves an ordinary note alone: no redaction, no reclassification', async () => {
    const id = await capture(
      'We agreed the token budget is 8k and the password policy is reviewed quarterly.',
    );
    const ev = await db.migratorPool.query<{ sensitivity: string }>(
      `SELECT sensitivity FROM evidence WHERE id = $1`,
      [id],
    );
    expect(ev.rows[0]!.sensitivity).toBe('internal');
    const { rows } = await db.migratorPool.query<{ egress_text: string | null }>(
      `SELECT egress_text FROM document_segments WHERE evidence_id = $1`,
      [id],
    );
    expect(rows.every((r) => r.egress_text === null)).toBe(true);
  });
});

describe('Migration 0024 — speaker labels are scanned too', () => {
  const classification = async (evidenceId: string) => {
    const { rows } = await db.migratorPool.query<{
      evidence: string;
      segment: string;
      kinds: string[] | null;
      egress: string | null;
      speaker: string | null;
    }>(
      `SELECT e.sensitivity AS evidence, s.sensitivity AS segment, s.secret_kinds AS kinds,
              s.egress_text AS egress, s.speaker
         FROM document_segments s JOIN evidence e ON e.id = s.evidence_id
        WHERE s.evidence_id = $1`,
      [evidenceId],
    );
    return rows[0]!;
  };

  it('classifies a note whose speaker label carries a secret, from any writer', async () => {
    const id = await capture('the quarterly numbers look fine');
    expect((await classification(id)).evidence).toBe('internal');

    // A writer that skips the application checks: the trigger is the guarantee.
    await db.migratorPool.query(
      `UPDATE document_segments SET speaker = $2 WHERE evidence_id = $1`,
      [id, `ops ${AWS}`],
    );
    const after = await classification(id);
    expect(after.evidence).toBe('secret');
    expect(after.segment).toBe('secret');
    expect(after.kinds).toEqual(['aws_access_key']);
    // The label is evidence and is not rewritten; only content has an egress form.
    expect(after.speaker).toBe(`ops ${AWS}`);
    expect(after.egress).toBeNull();
  });

  it('classifies a secret kept in the machine label a person replaced', async () => {
    const id = await capture('the deploy went out on time');
    await db.migratorPool.query(
      `UPDATE document_segments SET speaker = 'Ana', original_speaker = $2 WHERE evidence_id = $1`,
      [id, GITHUB],
    );
    const after = await classification(id);
    expect(after.evidence).toBe('secret');
    expect(after.kinds).toEqual(['github_token']);
  });

  it('rescans rows labelled before it, and raises the jobs still queued for them', async () => {
    const id = await capture('the migration window is on sunday');
    // A row as 0023 left it: a secret in the label, the note still `internal`, and an embed job
    // queued at `internal`. The trigger is switched off to write it the way the old one did.
    await db.migratorPool.query('ALTER TABLE document_segments DISABLE TRIGGER USER');
    try {
      await db.migratorPool.query(
        `UPDATE document_segments SET speaker = $2 WHERE evidence_id = $1`,
        [id, `ops ${AWS}`],
      );
    } finally {
      await db.migratorPool.query('ALTER TABLE document_segments ENABLE TRIGGER USER');
    }
    // Held by a worker right now, chosen for the old rating.
    const worker = await db.migratorPool.query<{ id: string }>(
      `SELECT register_compute_worker($1, 'internal-only', '["embed"]'::jsonb, 'internal', 't')
                AS id`,
      [SEED.alice.servicePrincipalId],
    );
    const leasedTo = worker.rows[0]!.id;
    await db.migratorPool.query(
      `UPDATE ai_jobs SET status = 'leased', leased_by_worker = $2, leased_at = now(),
                          lease_until = now() + interval '10 minutes'
        WHERE payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id',
              (SELECT id::text FROM document_segments WHERE evidence_id = $1)))`,
      [id, leasedTo],
    );
    expect((await classification(id)).evidence).toBe('internal');

    // The migration is written to be re-runnable; running it again is its backfill.
    const sql = await readFile(
      new URL('../../infra/migrations/0024_speaker_label_secrets.up.sql', import.meta.url),
      'utf8',
    );
    await db.migratorPool.query(sql);

    expect((await classification(id)).evidence).toBe('secret');
    const jobs = await jobTextFor(id);
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.every((job) => job.sensitivity === 'secret')).toBe(true);
    // The held job is cancelled, so whatever its old holder sends back is refused, and a fresh
    // copy with its own id waits for a worker allowed to see it.
    const states = await db.migratorPool.query<{ status: string; leased_by_worker: string | null }>(
      `SELECT status, leased_by_worker FROM ai_jobs
        WHERE payload -> 'segments' @> jsonb_build_array(jsonb_build_object('segment_id',
              (SELECT id::text FROM document_segments WHERE evidence_id = $1)))
        ORDER BY created_at`,
      [id],
    );
    expect(states.rows.map((row) => row.status)).toEqual(['cancelled', 'pending']);
    expect(states.rows[1]!.leased_by_worker).toBeNull();
    // A completion from the old holder resolves nothing: the job it holds is no longer leased.
    const held = await db.migratorPool.query<{ id: string }>(
      `SELECT id FROM ai_jobs WHERE leased_by_worker = $1`,
      [leasedTo],
    );
    expect(held.rows.length).toBeGreaterThan(0);
    for (const row of held.rows) {
      const resolved = await db.migratorPool.query(
        'SELECT * FROM resolve_leased_job($1, $2, false)',
        [row.id, SEED.alice.servicePrincipalId],
      );
      expect(resolved.rowCount).toBe(0);
    }
  });

  it('leaves an ordinary label alone', async () => {
    const id = await capture('lunch is at noon');
    await db.migratorPool.query(
      `UPDATE document_segments SET speaker = 'speaker_2' WHERE evidence_id = $1`,
      [id],
    );
    const after = await classification(id);
    expect(after.evidence).toBe('internal');
    expect(after.kinds).toBeNull();
  });
});
