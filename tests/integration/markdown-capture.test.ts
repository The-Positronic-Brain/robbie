import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  createCaptureHandler,
  type CreateCapturePayload,
} from '../../services/brain-api/src/modules/evidence/application/create-capture.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { search } from '../../services/brain-api/src/modules/retrieval/application/search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Issue #2 — loading Markdown into the brain, end to end: the capture command, the indexing
 * worker, and search, against a real PostgreSQL.
 */

let db: TestDatabase;

const NOTE = [
  '---',
  'title: Clinic pilot',
  'tags: [pilot]',
  '---',
  '# Pilot',
  '',
  'The pilot ships to three clinics in February.',
  '',
  '## Setup',
  '',
  '```bash',
  '# install the agent',
  'curl -fsSL example.invalid/install.sh | sh',
  '',
  'agent start --clinic all',
  '```',
].join('\n');

async function captureAndIndex(payload: Omit<CreateCapturePayload, 'kind'>) {
  const output = await executeCommand(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType: 'capture.create',
      organizationId: SEED.alice.organizationId,
      spaceId: SEED.alice.spaceId,
      actor: { type: 'user', id: SEED.alice.userId, deviceId: SEED.alice.deviceId },
      payload: { kind: 'text' as const, ...payload },
    },
    createCaptureHandler,
  );
  const evidenceId = output.result.evidenceId;
  const jobs = await leaseJobs(db.workerPool, ['capture.index'], { workerId: 'md-test' });
  const job = jobs.find((j) => (j.payload as { evidence_id: string }).evidence_id === evidenceId);
  await runJob(db.workerPool, job!, captureIndexHandler, () => {});
  const evidence = (
    await db.migratorPool.query<{ title: string | null; media_type: string }>(
      'SELECT title, media_type FROM evidence WHERE id = $1',
      [evidenceId],
    )
  ).rows[0]!;
  const segments = (
    await db.migratorPool.query<{ content: string; heading_path: string[] }>(
      'SELECT content, heading_path FROM document_segments WHERE evidence_id = $1 ORDER BY ordinal',
      [evidenceId],
    )
  ).rows;
  return { evidenceId, evidence, segments };
}

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('a Markdown capture', () => {
  it('is stored as Markdown, titled from the note, and segmented as Markdown', async () => {
    const { evidence, segments } = await captureAndIndex({
      text: NOTE,
      mediaType: 'text/markdown',
    });
    expect(evidence).toEqual({ title: 'Clinic pilot', media_type: 'text/markdown' });

    // Front matter is not something the note says.
    expect(segments.some((s) => s.content.includes('tags:'))).toBe(false);
    // The script is one citation, under its real heading, not split at its blank line.
    const code = segments.find((s) => s.content.startsWith('```bash'));
    expect(code?.content).toContain('agent start --clinic all');
    expect(code?.heading_path).toEqual(['Pilot', 'Setup']);
    expect(segments.some((s) => s.heading_path.includes('install the agent'))).toBe(false);
  });

  it('is inferred from a .md path when the client does not declare it', async () => {
    // What the desktop bridge already sends for a file in an authorised folder.
    const { evidence } = await captureAndIndex({
      text: '# From the bridge\n\nA note captured from a folder.',
      metadata: { source: 'desktop-bridge', path: 'notes/bridge.md' },
    });
    expect(evidence).toEqual({ title: 'From the bridge', media_type: 'text/markdown' });
  });

  it('keeps an explicit title, and plain text stays plain', async () => {
    const titled = await captureAndIndex({
      text: '# Heading\n\nBody.',
      title: 'Chosen by the person',
      mediaType: 'text/markdown',
    });
    expect(titled.evidence.title).toBe('Chosen by the person');

    const plain = await captureAndIndex({ text: 'Just a thought.', title: 'Thought' });
    expect(plain.evidence.media_type).toBe('text/plain');
  });

  it('is findable, with a citation into the note', async () => {
    const { evidenceId } = await captureAndIndex({
      text: '# Findable\n\nThe kickoff for the dental pilot is on Monday.',
      mediaType: 'text/markdown',
    });
    const results = await search(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: SEED.alice.organizationId },
      { query: 'dental pilot kickoff', spaceIds: [SEED.alice.spaceId] },
    );
    const hit = results.hits.find((h) => h.evidence_id === evidenceId);
    expect(hit).toBeDefined();
    expect(hit!.citations[0]!.snippet).toContain('<b>dental</b>');
  });
});
