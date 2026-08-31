import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The voice-note pipeline end to end (spec §17.2, §17.3, §18).
 *
 * upload session → chunks → evidence → transcribe job → worker fetches the audio → transcript
 * as timed segments → findable by search.
 *
 * The assertions that matter most are the refusals, because this is the first endpoint that
 * accepts bytes: an upload that lies about its size, a chunk at the wrong offset, a worker
 * reaching for a recording it does not hold a lease on.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let storeRoot: string;
let aliceToken: string;
let bobToken: string;
let workerToken: string;
let workerId: string;

/**
 * Not real audio — nothing decodes it here. The pipeline only ever moves opaque bytes.
 *
 * Most tests need *distinct* bytes, because captures deduplicate on content hash within a
 * space (§11.2 step 4): a second identical recording returns the first note's id and enqueues
 * nothing, and every assertion downstream would then be about a job that was never created.
 */
const RECORDING = Buffer.from('a'.repeat(3000) + 'b'.repeat(3000), 'utf8');
const RECORDING_HASH = createHash('sha256').update(RECORDING).digest('hex');

let nonce = 0;
function distinctRecording(): { bytes: Buffer; hash: string } {
  nonce += 1;
  const bytes = Buffer.concat([RECORDING, Buffer.from(`-${nonce}`.padEnd(16, '.'), 'utf8')]);
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

const mint = (subject: 'alice' | 'bob') =>
  new DevIssuerProvider({ issuer: DEV_ISSUER, audience: 'robbie-brain-api', secret: SECRET }).issue(
    { subject, email: SEED[subject].email, deviceId: SEED[subject].deviceId },
  );

const asUser = (token: string, organizationId = ORG) => ({
  authorization: `Bearer ${token}`,
  'x-robbie-organization': organizationId,
});

function openUpload(body: Record<string, unknown>, token = aliceToken) {
  return app.inject({
    method: 'POST',
    url: '/v1/uploads',
    headers: { ...asUser(token), 'content-type': 'application/json' },
    payload: { space_id: SPACE, kind: 'audio', media_type: 'audio/webm', ...body },
  });
}

function sendChunk(uploadId: string, offset: number, chunk: Buffer, token = aliceToken) {
  return app.inject({
    method: 'PATCH',
    url: `/v1/uploads/${uploadId}?offset=${offset}`,
    headers: { ...asUser(token), 'content-type': 'application/octet-stream' },
    payload: chunk,
  });
}

/** Open a session and push a whole distinct recording through it. */
async function captureNote(
  extra: Record<string, unknown> = {},
): Promise<{ evidenceId: string; bytes: Buffer }> {
  const { bytes, hash } = distinctRecording();
  const opened = await openUpload({
    byte_size: bytes.length,
    content_hash: hash,
    title: 'a voice note',
    ...extra,
  });
  const uploadId = opened.json().upload_id as string;

  const half = Math.floor(bytes.length / 2);
  await sendChunk(uploadId, 0, bytes.subarray(0, half));
  const done = await sendChunk(uploadId, half, bytes.subarray(half));
  return { evidenceId: done.json().evidence_id as string, bytes };
}

/**
 * Run the outbox job brain-worker would run for one note, so its transcribe job is enqueued.
 *
 * Scoped to a single evidence id rather than draining everything pending, so each test's
 * assertions are about its own note and not about whatever an earlier test left behind.
 */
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

/**
 * Lease the transcribe job for one note.
 *
 * Scoped to an evidence id rather than "whatever comes back first". The queue is
 * installation-wide, so a test that leased by position would silently complete a job another
 * test enqueued — which is not a hypothetical: it made the confidence assertion fail in the
 * full run and pass in isolation.
 */
async function leaseTranscribeJob(evidenceId?: string) {
  const leased = await app.inject({
    method: 'POST',
    url: '/v1/workers/jobs/lease',
    headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
    payload: { worker_id: workerId, capabilities: ['transcribe'], max_jobs: 10 },
  });
  const jobs = leased.json().jobs as { id: string; payload: { evidence_id?: string } }[];
  if (!evidenceId) return jobs[0];
  const match = jobs.find((job) => job.payload.evidence_id === evidenceId);
  if (!match) throw new Error(`no transcribe job was leased for ${evidenceId}`);
  return match;
}

beforeAll(async () => {
  db = await startTestDatabase();
  storeRoot = await mkdtemp(join(tmpdir(), 'robbie-objects-'));

  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      objectStoreRoot: storeRoot,
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

  aliceToken = await mint('alice');
  bobToken = await mint('bob');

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
    headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
    payload: {
      name: 'transcriber',
      capabilities: ['transcribe', 'embed'],
      sensitivity_ceiling: 'internal',
    },
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
});

describe('§17.2 — the upload session', () => {
  it('reports where to resume from', async () => {
    const opened = await openUpload({ byte_size: RECORDING.length });
    expect(opened.statusCode).toBe(201);
    const uploadId = opened.json().upload_id as string;
    expect(opened.json().received_bytes).toBe(0);

    const first = await sendChunk(uploadId, 0, RECORDING.subarray(0, 1000));
    expect(first.json().received_bytes).toBe(1000);

    // What a client asks after its connection dropped, and the only thing that makes §17.3's
    // "upload reanudable" more than a wish.
    const status = await app.inject({
      method: 'GET',
      url: `/v1/uploads/${uploadId}`,
      headers: asUser(aliceToken),
    });
    expect(status.json().received_bytes).toBe(1000);
  });

  it('refuses a chunk that starts beyond what has arrived', async () => {
    const opened = await openUpload({ byte_size: RECORDING.length });
    const uploadId = opened.json().upload_id as string;

    // Writing at 2000 when 0 bytes are in would leave a hole the file's length hides.
    const gap = await sendChunk(uploadId, 2000, RECORDING.subarray(0, 100));
    expect(gap.statusCode).toBe(400);
    expect(gap.json().detail).toMatch(/resume from received_bytes/i);
  });

  it('re-sending a chunk converges instead of appending twice', async () => {
    const opened = await openUpload({ byte_size: RECORDING.length });
    const uploadId = opened.json().upload_id as string;

    await sendChunk(uploadId, 0, RECORDING.subarray(0, 1000));
    // The response to the first attempt was lost; the client sends it again (§10.4).
    const again = await sendChunk(uploadId, 0, RECORDING.subarray(0, 1000));
    expect(again.json().received_bytes).toBe(1000);
  });

  it('refuses to write past the declared size', async () => {
    const opened = await openUpload({ byte_size: 100 });
    const uploadId = opened.json().upload_id as string;
    const over = await sendChunk(uploadId, 0, RECORDING.subarray(0, 500));
    expect(over.statusCode).toBe(400);
  });

  it('rejects bytes that do not match the declared digest', async () => {
    const opened = await openUpload({
      byte_size: RECORDING.length,
      content_hash: createHash('sha256').update('something else').digest('hex'),
    });
    const uploadId = opened.json().upload_id as string;

    await sendChunk(uploadId, 0, RECORDING.subarray(0, RECORDING.length / 2));
    const finished = await sendChunk(
      uploadId,
      RECORDING.length / 2,
      RECORDING.subarray(RECORDING.length / 2),
    );

    // Caught here, where the answer is "send it again", rather than at playback.
    expect(finished.statusCode).toBe(400);
    expect(finished.json().detail).toMatch(/do not match/i);
  });

  it('is invisible to another tenant', async () => {
    const opened = await openUpload({ byte_size: RECORDING.length });
    const uploadId = opened.json().upload_id as string;

    const bob = await app.inject({
      method: 'GET',
      url: `/v1/uploads/${uploadId}`,
      headers: asUser(bobToken, SEED.bob.organizationId),
    });
    // §8.4 — indistinguishable from an id that was never issued.
    expect(bob.statusCode).toBe(404);
  });
});

describe('§18 — a completed upload becomes a voice note', () => {
  it('creates playable evidence and lists it', async () => {
    const { evidenceId, bytes } = await captureNote();
    expect(evidenceId).toBeTruthy();

    const listed = await app.inject({
      method: 'GET',
      url: `/v1/evidence/audio?space_ids=${SPACE}`,
      headers: asUser(aliceToken),
    });
    const note = listed.json().items.find((item: { id: string }) => item.id === evidenceId);
    expect(note.title).toBe('a voice note');
    // Durable and playable before a single word has been transcribed.
    expect(note.ingest_state).toBe('stored');

    const content = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/content`,
      headers: asUser(aliceToken),
    });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload.equals(bytes)).toBe(true);
  });

  it('does not serve a recording to another tenant', async () => {
    const { evidenceId } = await captureNote();
    const bob = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/content`,
      headers: asUser(bobToken, SEED.bob.organizationId),
    });
    expect(bob.statusCode).toBe(404);
  });

  it('replays rather than duplicating when the same recording is captured twice', async () => {
    const send = async () => {
      const opened = await openUpload({
        byte_size: RECORDING.length,
        content_hash: RECORDING_HASH,
        title: 'the same note twice',
      });
      const uploadId = opened.json().upload_id as string;
      const done = await sendChunk(uploadId, 0, RECORDING);
      return done.json().evidence_id as string;
    };

    // Two separate sessions, byte-identical content. Deduplicated within the space, never
    // across spaces (§11.2 step 4, ADR 0009).
    expect(await send()).toBe(await send());
  });
});

describe('§15.2 — the worker sees only the job it leased', () => {
  it('leases a transcribe job carrying a URL for the audio', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);

    const job = await leaseTranscribeJob(evidenceId);
    expect(job.job_type).toBe('transcribe');
    // Relative, so nothing in the queue can point a credentialed worker at another host.
    expect(job.input_urls.audio).toBe(`/v1/workers/jobs/${job.id}/inputs/audio`);
  });

  it('serves the recording to the worker holding the lease', async () => {
    const { evidenceId, bytes } = await captureNote();
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    const audio = await app.inject({
      method: 'GET',
      url: job.input_urls.audio,
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(audio.statusCode).toBe(200);
    expect(audio.rawPayload.equals(bytes)).toBe(true);
    // Never cached: the URL outlives the right to read what is behind it.
    expect(audio.headers['cache-control']).toBe('no-store');
  });

  it('refuses a job input to a user session', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    const asPerson = await app.inject({
      method: 'GET',
      url: job.input_urls.audio,
      headers: asUser(aliceToken),
    });
    // The worker endpoints take a service principal, never a human session (§7.5).
    expect(asPerson.statusCode).toBe(401);
  });

  it('applies a transcript as timed, speaker-labelled segments', async () => {
    const { evidenceId } = await captureNote({ diarize: true });
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    const completed = await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'faster-whisper/large-v3-turbo+pyannote/speaker-diarization-3.1',
        output: {
          language: 'es',
          language_confidence: 0.98,
          duration_seconds: 4,
          speaker_count: 2,
          text: 'listo si vamos',
          segments: [
            { start: 0, end: 1.5, text: 'listo', speaker: 'speaker_1', confidence: 0.9 },
            { start: 2.5, end: 3.5, text: 'si vamos', speaker: 'speaker_2', confidence: 0.8 },
          ],
        },
      },
    });
    expect(completed.json().accepted).toBe(true);

    const detail = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });
    const body = detail.json();
    expect(body.language).toBe('es');
    expect(body.speaker_count).toBe(2);
    expect(body.duration_ms).toBe(4000);
    expect(body.transcript.map((line: { speaker: string }) => line.speaker)).toEqual([
      'speaker_1',
      'speaker_2',
    ]);
    // Millisecond offsets are what make a transcript seekable rather than only readable.
    expect(body.transcript[0].start_ms).toBe(0);
    expect(body.transcript[1].start_ms).toBe(2500);
  });

  it('makes the transcript findable by search, with a citation', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'faster-whisper/large-v3-turbo',
        output: {
          language: 'en',
          language_confidence: 0.99,
          duration_seconds: 2,
          speaker_count: 0,
          text: 'remember the quarterly budget deadline',
          segments: [{ start: 0, end: 2, text: 'remember the quarterly budget deadline' }],
        },
      },
    });

    // A transcript is a document segment like any other, which is exactly why this works
    // without retrieval knowing that audio exists (ADR 0018).
    const found = await app.inject({
      method: 'POST',
      url: '/v1/search',
      headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
      payload: { query: 'quarterly budget deadline', space_ids: [SPACE], limit: 10 },
    });
    const hit = found
      .json()
      .hits.find((h: { evidence_id: string }) => h.evidence_id === evidenceId);
    expect(hit).toBeDefined();
    expect(hit.citations.length).toBeGreaterThan(0);
  });

  it('rebuilds rather than doubles when a transcript is applied twice', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);

    const output = {
      language: 'en',
      language_confidence: 0.9,
      duration_seconds: 1,
      speaker_count: 0,
      text: 'once',
      segments: [{ start: 0, end: 1, text: 'once' }],
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const job = await leaseTranscribeJob(evidenceId);
      if (!job) break;
      await app.inject({
        method: 'POST',
        url: `/v1/workers/jobs/${job.id}/complete`,
        headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
        payload: { model_id: 'test', output },
      });
      // A second run needs a second job; re-enqueue as a retry would.
      await withTenantTransaction(
        db.appPool,
        { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
        async (client) => {
          await client.query(
            `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                  required_capability)
             VALUES ($1,$2,'transcribe',$3::jsonb,'internal','transcribe')`,
            [ORG, SPACE, JSON.stringify({ evidence_id: evidenceId })],
          );
        },
      );
    }

    const detail = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });
    expect(detail.json().transcript).toHaveLength(1);
  });

  it('records the model own confidence on the note', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'faster-whisper/small',
        confidence: 0.77,
        output: {
          language: 'es',
          language_confidence: 0.95,
          duration_seconds: 3,
          speaker_count: 0,
          text: 'hola',
          segments: [{ start: 0, end: 3, text: 'hola', confidence: 0.77 }],
        },
      },
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });
    // The decoder's number, not the server's judgement — §11.3 keeps those apart, and storing
    // neither is how a transcript comes to look more certain than it is.
    expect(detail.json().transcript_confidence).toBeCloseTo(0.77);
  });

  it('a transcript that will never arrive stops the note saying it is in progress', async () => {
    const { evidenceId } = await captureNote({ diarize: true });
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    // What a worker without a diarizer reports: permanent for this job, and precise.
    await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/fail`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        error_code: 'diarization_unavailable',
        message: 'job requested diarization but ROBBIE_DIARIZATION_PROVIDER is not configured',
        retryable: false,
      },
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });
    const body = detail.json();
    // Left at 'parsed' this reads as "Transcribing" forever, with the reason buried in a queue
    // table nobody looks at.
    expect(body.ingest_state).toBe('failed');
    expect(body.ingest_error).toMatch(/diarization_unavailable/);
  });

  it('rejects a result that is not a transcript', async () => {
    const { evidenceId } = await captureNote();
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    const bad = await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: { output: { nonsense: true } },
    });
    // §3.4 — a worker returns a proposal, and the server validates it before anything is
    // written. Accepting an unexpected shape here is how model output becomes state.
    expect(bad.json().accepted).toBe(false);
  });
});
