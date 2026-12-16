import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Attention — notifications and the interruption budget (spec §5.1).
 *
 * The properties worth asserting are not "a row appears". They are:
 *
 *   - a transcript that lands, and one that never will, both reach the person who dictated it;
 *   - and reach only that person, even when the space has other readers;
 *   - the inbox is always complete, while the interruption is a separate, recorded decision;
 *   - a quiet hour withholds the buzz, not the notification;
 *   - the same event twice produces one notification, because retries are normal;
 *   - and asking for the undelivered ones is what stops a phone buzzing twice.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let storeRoot: string;
let aliceToken: string;
let workerToken: string;
let workerId: string;

const RECORDING = Buffer.from('a'.repeat(3000) + 'b'.repeat(3000), 'utf8');
let nonce = 0;
function distinctRecording(): { bytes: Buffer; hash: string } {
  nonce += 1;
  const bytes = Buffer.concat([RECORDING, Buffer.from(`-${nonce}`.padEnd(16, '.'), 'utf8')]);
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

const asUser = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-robbie-organization': ORG,
  'content-type': 'application/json',
});

const asWorker = () => ({
  authorization: `Bearer ${workerToken}`,
  'content-type': 'application/json',
});

async function captureNote(title: string): Promise<string> {
  const { bytes, hash } = distinctRecording();
  const opened = await app.inject({
    method: 'POST',
    url: '/v1/uploads',
    headers: asUser(aliceToken),
    payload: {
      space_id: SPACE,
      kind: 'audio',
      media_type: 'audio/webm',
      byte_size: bytes.length,
      content_hash: hash,
      title,
    },
  });
  const uploadId = opened.json().upload_id as string;
  const done = await app.inject({
    method: 'PATCH',
    url: `/v1/uploads/${uploadId}?offset=0`,
    headers: { ...asUser(aliceToken), 'content-type': 'application/octet-stream' },
    payload: bytes,
  });
  return done.json().evidence_id as string;
}

async function enqueueTranscribe(evidenceId: string): Promise<void> {
  const { audioTranscribeHandler } =
    await import('../../services/brain-worker/src/handlers/audio-transcribe.js');
  const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

  const job = await withTenantTransaction(db.appPool, ctx, async (client) => {
    const { rows } = await client.query<{ id: string; job_type: string; payload: unknown }>(
      `SELECT id, job_type, payload FROM outbox_jobs
       WHERE job_type = 'audio.transcribe' AND payload ->> 'evidence_id' = $1`,
      [evidenceId],
    );
    return rows[0];
  });
  if (!job) throw new Error(`no audio.transcribe job was enqueued for ${evidenceId}`);

  await withTenantTransaction(db.appPool, ctx, async (client) => {
    await audioTranscribeHandler(client, {
      id: job.id,
      organizationId: ORG,
      spaceId: SPACE,
      jobType: job.job_type,
      payload: job.payload,
      attempts: 1,
      maxAttempts: 3,
      traceId: null,
    });
  });
}

async function leaseTranscribeJob(evidenceId: string) {
  const leased = await app.inject({
    method: 'POST',
    url: '/v1/workers/jobs/lease',
    headers: asWorker(),
    payload: { worker_id: workerId, capabilities: ['transcribe'], max_jobs: 10 },
  });
  // The server's own answer, not `undefined.find`. A lease that was refused for a reason —
  // a schema violation, an expired worker token — is worth reading rather than guessing at.
  if (leased.statusCode !== 200) throw new Error(`lease ${leased.statusCode}: ${leased.body}`);
  const jobs = leased.json().jobs as { id: string; payload: { evidence_id?: string } }[];
  const match = jobs.find((job) => job.payload.evidence_id === evidenceId);
  if (!match) throw new Error(`no transcribe job was leased for ${evidenceId}`);
  return match;
}

/** Capture, enqueue, lease, and hand back a transcript. */
async function transcribe(title: string): Promise<string> {
  const evidenceId = await captureNote(title);
  await enqueueTranscribe(evidenceId);
  const job = await leaseTranscribeJob(evidenceId);

  await app.inject({
    method: 'POST',
    url: `/v1/workers/jobs/${job.id}/complete`,
    headers: asWorker(),
    payload: {
      worker_id: workerId,
      output: {
        segments: [
          { start: 0, end: 2, text: 'The first thing said.' },
          { start: 2, end: 4, text: 'And the second.' },
        ],
        text: 'The first thing said. And the second.',
        language: 'en',
        language_confidence: 0.98,
        speaker_count: 1,
        duration_seconds: 4,
      },
      model_id: 'whisper-test',
    },
  });
  return evidenceId;
}

/** Capture, then let the job die without a transcript. */
async function failTranscription(title: string, reason: string): Promise<string> {
  const evidenceId = await captureNote(title);
  await enqueueTranscribe(evidenceId);
  const job = await leaseTranscribeJob(evidenceId);

  await app.inject({
    method: 'POST',
    url: `/v1/workers/jobs/${job.id}/fail`,
    headers: asWorker(),
    payload: {
      worker_id: workerId,
      error_code: 'transcription_unavailable',
      message: reason,
      // Non-retryable, so it dead-letters on this attempt and the note stops saying it is
      // in progress — which is the moment there is anything to tell anyone.
      retryable: false,
    },
  });
  return evidenceId;
}

const inbox = (query = '') =>
  app.inject({
    method: 'GET',
    url: `/v1/notifications${query}`,
    headers: asUser(aliceToken),
  });

const findFor = async (evidenceId: string, query = '?status=all') => {
  const response = await inbox(query);
  return (response.json().items as { subject_id: string }[]).filter(
    (item) => item.subject_id === evidenceId,
  );
};

async function setPreferences(body: Record<string, unknown>) {
  const response = await app.inject({
    method: 'PUT',
    url: '/v1/attention/preferences',
    headers: asUser(aliceToken),
    payload: body,
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

beforeAll(async () => {
  db = await startTestDatabase();
  storeRoot = await mkdtemp(join(tmpdir(), 'robbie-attention-'));

  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: storeRoot,
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

  const provider = new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  });
  aliceToken = await provider.issue({ subject: 'alice', email: SEED.alice.email });

  const token = await app.inject({
    method: 'POST',
    url: '/v1/auth/token',
    payload: {
      grant_type: 'client_credentials',
      client_id: 'alice-agent',
      client_secret: DEV_CLIENT_SECRET,
    },
  });
  workerToken = token.json().access_token;

  const registered = await app.inject({
    method: 'POST',
    url: '/v1/workers/register',
    headers: asWorker(),
    payload: {
      name: 'attention-transcriber',
      capabilities: ['transcribe', 'embed'],
      sensitivity_ceiling: 'internal',
    },
  });
  workerId = registered.json().worker_id;
}, 240_000);

beforeEach(async () => {
  /*
   * A clean inbox and a clean budget before each test.
   *
   * The hourly cap counts every interruption in the last hour, so without this the fourth
   * test in the file is measuring the first three. Deleting the rows outright rather than
   * ageing them: `notify_user` deduplicates on (user, dedupe_key), and a test that re-uses an
   * evidence id would otherwise silently get no notification at all.
   */
  await db.migratorPool.query('DELETE FROM notifications');

  await setPreferences({
    quiet_from: null,
    quiet_to: null,
    time_zone: 'UTC',
    max_interruptions_per_hour: 100,
    min_priority: 'low',
    urgent_overrides_quiet: true,
  });
});

afterAll(async () => {
  await app?.close();
  await db?.stop();
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
});

describe('a transcript announces itself', () => {
  it('tells the person who dictated it', async () => {
    const evidenceId = await transcribe('the standup notes');
    const [notification] = await findFor(evidenceId);

    expect(notification).toBeDefined();
    expect(notification!.kind).toBe('evidence.transcribed');
    expect(notification!.title).toContain('the standup notes');
    expect(notification!.subject_type).toBe('evidence');
  });

  it('says nothing at all about what was said', async () => {
    const evidenceId = await transcribe('a private dictation');
    const [notification] = await findFor(evidenceId);
    // §24 — IDs and counts, never content. The words are behind the subject id.
    expect(notification!.body).not.toContain('The first thing said');
    expect(notification!.body).toContain('2');
  });

  it('does not reach another person who can read the same space', async () => {
    const evidenceId = await transcribe('shared space note');

    const carolToken = await new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: SECRET,
    }).issue({ subject: 'bob', email: SEED.bob.email });

    const theirs = await app.inject({
      method: 'GET',
      url: '/v1/notifications?status=all',
      headers: {
        authorization: `Bearer ${carolToken}`,
        'x-robbie-organization': SEED.bob.organizationId,
      },
    });
    const subjects = (theirs.json().items as { subject_id: string }[]).map((i) => i.subject_id);
    expect(subjects).not.toContain(evidenceId);
  });
});

describe('a transcript that will never arrive', () => {
  it('says so, with the reason', async () => {
    const evidenceId = await failTranscription(
      'the one that got away',
      'ROBBIE_TRANSCRIPTION_PROVIDER is not configured',
    );
    const [notification] = await findFor(evidenceId);

    expect(notification).toBeDefined();
    expect(notification!.kind).toBe('evidence.ingest_failed');
    expect(notification!.body).toContain('not configured');
  });

  it('rates it above an ordinary one, because it needs doing something about', async () => {
    const evidenceId = await failTranscription('another lost one', 'no worker has transcribe');
    const [notification] = await findFor(evidenceId);
    expect(notification!.priority).toBe('high');
  });
});

describe('the interruption budget', () => {
  it('withholds the buzz during a quiet hour, not the notification', async () => {
    // A window covering every hour of the day, so the assertion does not depend on when the
    // suite happens to run. `00:00`–`23:59` is a real span, not the empty window.
    await setPreferences({ quiet_from: '00:00', quiet_to: '23:59', time_zone: 'UTC' });

    const evidenceId = await transcribe('a note at a bad time');
    const [notification] = await findFor(evidenceId);

    expect(notification, 'the inbox is always complete').toBeDefined();
    expect(notification!.interrupt).toBe(false);
    expect(notification!.interrupt_reason).toBe('quiet_hours');
  });

  it('lets a high-priority failure past an ordinary threshold', async () => {
    await setPreferences({ min_priority: 'high', max_interruptions_per_hour: 100 });

    const failed = await failTranscription('urgent-ish', 'nothing can transcribe this');
    const [failure] = await findFor(failed);
    expect(failure!.interrupt).toBe(true);

    const ready = await transcribe('ordinary news');
    const [arrival] = await findFor(ready);
    expect(arrival!.interrupt).toBe(false);
    expect(arrival!.interrupt_reason).toBe('below_threshold');
  });

  it('stops interrupting once the hourly budget is spent', async () => {
    await setPreferences({ max_interruptions_per_hour: 1, min_priority: 'low' });

    const first = await transcribe('the first of many');
    const second = await transcribe('the second of many');

    expect((await findFor(first))[0]!.interrupt).toBe(true);
    const later = (await findFor(second))[0]!;
    expect(later.interrupt).toBe(false);
    expect(later.interrupt_reason).toBe('budget_exhausted');
  });

  it('refuses half a quiet window rather than storing permanent silence', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/v1/attention/preferences',
      headers: asUser(aliceToken),
      payload: { quiet_from: '23:00' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('keeps the settings it was not asked to change', async () => {
    await setPreferences({ time_zone: 'Europe/Madrid', max_interruptions_per_hour: 7 });
    const after = await setPreferences({ min_priority: 'high' });

    expect(after.time_zone).toBe('Europe/Madrid');
    expect(after.max_interruptions_per_hour).toBe(7);
    expect(after.min_priority).toBe('high');
  });
});

describe('the inbox', () => {
  it('produces one notification for an event that happened twice', async () => {
    const evidenceId = await transcribe('said once');
    const job = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'transcribe',$3::jsonb,'internal','transcribe') RETURNING id`,
          [ORG, SPACE, JSON.stringify({ evidence_id: evidenceId })],
        );
        return rows[0]!.id;
      },
    );

    const leased = await app.inject({
      method: 'POST',
      url: '/v1/workers/jobs/lease',
      headers: asWorker(),
      payload: { worker_id: workerId, capabilities: ['transcribe'], max_jobs: 10 },
    });
    const again = (leased.json().jobs as { id: string }[]).find((j) => j.id === job);
    expect(again, 'the second transcribe job should be leasable').toBeDefined();

    await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job}/complete`,
      headers: asWorker(),
      payload: {
        worker_id: workerId,
        output: {
          segments: [{ start: 0, end: 1, text: 'Said once again.' }],
          text: 'Said once again.',
          language: 'en',
          language_confidence: 0.98,
          speaker_count: 1,
          duration_seconds: 1,
        },
        model_id: 'whisper-test',
      },
    });

    expect(await findFor(evidenceId)).toHaveLength(1);
  });

  it('hands out an undelivered notification exactly once', async () => {
    const evidenceId = await transcribe('for the phone');

    const first = await inbox('?undelivered=true');
    const ids = (first.json().items as { subject_id: string }[]).map((i) => i.subject_id);
    expect(ids).toContain(evidenceId);

    // The second poll must not buzz for the same thing. It is still in the inbox.
    const second = await inbox('?undelivered=true');
    const again = (second.json().items as { subject_id: string }[]).map((i) => i.subject_id);
    expect(again).not.toContain(evidenceId);

    expect(await findFor(evidenceId)).toHaveLength(1);
  });

  it('marks one read without marking the rest', async () => {
    const kept = await transcribe('still unread');
    const cleared = await transcribe('about to be read');

    const target = (await findFor(cleared))[0]!;
    const marked = await app.inject({
      method: 'POST',
      url: '/v1/notifications/read',
      headers: asUser(aliceToken),
      payload: { ids: [target.id] },
    });
    expect(marked.statusCode).toBe(200);
    expect(marked.json().marked).toBe(1);

    const unread = (await inbox()).json().items as { subject_id: string }[];
    expect(unread.map((i) => i.subject_id)).toContain(kept);
    expect(unread.map((i) => i.subject_id)).not.toContain(cleared);
  });

  it('clears everything when no ids are named', async () => {
    await transcribe('one');
    await transcribe('two');

    const response = await app.inject({
      method: 'POST',
      url: '/v1/notifications/read',
      headers: asUser(aliceToken),
      payload: {},
    });
    expect(response.json().unread_count).toBe(0);
    expect((await inbox()).json().items).toHaveLength(0);
  });
});
