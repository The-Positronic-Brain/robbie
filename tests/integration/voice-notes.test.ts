import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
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
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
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

  it('carries the length the recorder measured, before any transcript', async () => {
    const { bytes, hash } = distinctRecording();
    const opened = await openUpload({
      byte_size: bytes.length,
      content_hash: hash,
      title: 'nine seconds',
      duration_ms: 9000,
    });
    const uploadId = opened.json().upload_id as string;
    const done = await sendChunk(uploadId, 0, bytes);
    const evidenceId = done.json().evidence_id as string;

    const note = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });

    // Without this the note reads 0:00 until a transcript gives it a length — and forever on an
    // installation with transcription switched off. Every client already measures it to stop its
    // own clock; the field simply did not exist on the wire.
    expect(note.json().duration_ms).toBe(9000);
    expect(note.json().ingest_state).toBe('stored');
  });

  it('lets a transcript correct the length the recorder guessed', async () => {
    const { bytes, hash } = distinctRecording();
    const opened = await openUpload({
      byte_size: bytes.length,
      content_hash: hash,
      duration_ms: 9000,
    });
    const uploadId = opened.json().upload_id as string;
    const evidenceId = (await sendChunk(uploadId, 0, bytes)).json().evidence_id as string;

    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);
    await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'test',
        output: {
          language: 'en',
          language_confidence: 0.9,
          duration_seconds: 4.2,
          speaker_count: 0,
          text: 'shorter than the phone thought',
          segments: [{ start: 0, end: 4.2, text: 'shorter than the phone thought' }],
        },
      },
    });

    const note = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/audio`,
      headers: asUser(aliceToken),
    });
    // The decoder read the file; the phone read a stopwatch. The decoder wins.
    expect(note.json().duration_ms).toBe(4200);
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

  it('returns the words when speaker labels were asked for and cannot be produced', async () => {
    /**
     * The failure this replaces destroyed the transcript. Ticking "more than one person" on an
     * installation with no diarizer marked the note `failed` with no words at all — the primary
     * artefact lost to protect a secondary one.
     */
    const { evidenceId } = await captureNote({ diarize: true });
    await enqueueTranscribe(evidenceId);
    const job = await leaseTranscribeJob(evidenceId);

    const completed = await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'faster-whisper/small',
        output: {
          language: 'es',
          language_confidence: 0.9,
          duration_seconds: 3,
          speaker_count: 0,
          diarization_unavailable: true,
          text: 'todo esto se escuchó',
          segments: [{ start: 0, end: 3, text: 'todo esto se escuchó' }],
        },
      },
    });
    expect(completed.json().accepted).toBe(true);

    const note = (await readNote(evidenceId)).json();
    expect(note.ingest_state).not.toBe('failed');
    expect(note.transcript).toHaveLength(1);
    expect(note.transcript[0].speaker).toBeNull();
    // Said on the note, not only in the job log: someone reading a conversation that came back
    // as one voice is owed the reason months later.
    expect(note.diarization_unavailable).toBe(true);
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

// ---------------------------------------------------------------------------
// §3.9 — correcting what the machine heard
// ---------------------------------------------------------------------------

/** A note with a two-line transcript already applied, ready to be corrected. */
async function transcribedNote(
  segments: { start: number; end: number; text: string; speaker?: string }[] = [
    { start: 0, end: 1.5, text: 'we are moving to postgres eighteen' },
    { start: 2, end: 3, text: 'rob easy will need the new column' },
  ],
): Promise<{ evidenceId: string; lines: { id: string; content: string }[] }> {
  const { evidenceId } = await captureNote({ diarize: segments.some((s) => s.speaker) });
  await enqueueTranscribe(evidenceId);
  const job = await leaseTranscribeJob(evidenceId);

  await app.inject({
    method: 'POST',
    url: `/v1/workers/jobs/${job.id}/complete`,
    headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
    payload: {
      model_id: 'faster-whisper/small',
      output: {
        language: 'en',
        language_confidence: 0.9,
        duration_seconds: 4,
        speaker_count: new Set(segments.map((s) => s.speaker).filter(Boolean)).size,
        text: segments.map((s) => s.text).join(' '),
        segments,
      },
    },
  });

  const detail = await app.inject({
    method: 'GET',
    url: `/v1/evidence/${evidenceId}/audio`,
    headers: asUser(aliceToken),
  });
  return { evidenceId, lines: detail.json().transcript };
}

function correct(
  evidenceId: string,
  segments: { id: string; content?: string; speaker?: string | null }[],
  token = aliceToken,
  clientCommandId = crypto.randomUUID(),
  organizationId = ORG,
) {
  return app.inject({
    method: 'PATCH',
    url: `/v1/evidence/${evidenceId}/transcript`,
    headers: { ...asUser(token, organizationId), 'content-type': 'application/json' },
    payload: { client_command_id: clientCommandId, segments },
  });
}

const readNote = (evidenceId: string, token = aliceToken) =>
  app.inject({
    method: 'GET',
    url: `/v1/evidence/${evidenceId}/audio`,
    headers: asUser(token),
  });

describe('§3.9 — a person corrects the transcript', () => {
  it('changes the words and keeps what the model produced', async () => {
    const { evidenceId, lines } = await transcribedNote();

    const response = await correct(evidenceId, [
      { id: lines[1]!.id, content: 'Robbie will need the new column' },
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json().corrected).toBe(1);
    expect(response.json().reverted).toBe(0);

    const after = (await readNote(evidenceId)).json();
    expect(after.transcript[1].content).toBe('Robbie will need the new column');
    // The whole point: the machine's reading survives the correction, so "what did the model
    // actually say" stays answerable and the change can be undone.
    expect(after.transcript[1].original_content).toBe('rob easy will need the new column');
    expect(after.transcript[1].edited_at).not.toBeNull();
    // Untouched lines stay untouched, and stay unmarked.
    expect(after.transcript[0].content).toBe('we are moving to postgres eighteen');
    expect(after.transcript[0].edited_at).toBeNull();
    // The list says so without anyone opening the note.
    expect(after.transcript_edited_at).not.toBeNull();
  });

  it('leaves the recording exactly as it was', async () => {
    const { evidenceId, lines } = await transcribedNote();
    const before = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/content`,
      headers: asUser(aliceToken),
    });

    await correct(evidenceId, [{ id: lines[0]!.id, content: 'something else entirely' }]);

    const after = await app.inject({
      method: 'GET',
      url: `/v1/evidence/${evidenceId}/content`,
      headers: asUser(aliceToken),
    });
    // Audio is content-addressed evidence; a transcript is derived material (§3.9). Editing
    // the reading must not be able to touch the thing being read.
    expect(after.rawPayload.equals(before.rawPayload)).toBe(true);
  });

  it('putting the model words back clears the mark', async () => {
    const { evidenceId, lines } = await transcribedNote();
    const original = lines[1]!.content;

    await correct(evidenceId, [{ id: lines[1]!.id, content: 'a wrong guess' }]);
    const reverted = await correct(evidenceId, [{ id: lines[1]!.id, content: original }]);

    expect(reverted.json().reverted).toBe(1);
    expect(reverted.json().corrected).toBe(0);

    const after = (await readNote(evidenceId)).json();
    expect(after.transcript[1].content).toBe(original);
    // Not "corrected back to what it was" — the line is the machine's again, and saying
    // otherwise would leave a mark that means nothing.
    expect(after.transcript[1].edited_at).toBeNull();
    expect(after.transcript[1].original_content).toBeNull();
  });

  it('a second revision still compares against the model, not the last edit', async () => {
    const { evidenceId, lines } = await transcribedNote();

    await correct(evidenceId, [{ id: lines[0]!.id, content: 'first attempt' }]);
    await correct(evidenceId, [{ id: lines[0]!.id, content: 'second attempt' }]);

    const after = (await readNote(evidenceId)).json();
    expect(after.transcript[0].content).toBe('second attempt');
    expect(after.transcript[0].original_content).toBe('we are moving to postgres eighteen');
  });

  it('reassigns a line to another voice, and can drop the label', async () => {
    const { evidenceId, lines } = await transcribedNote([
      { start: 0, end: 1, text: 'i think so', speaker: 'speaker_1' },
      { start: 1, end: 2, text: 'i disagree', speaker: 'speaker_1' },
    ]);

    // Diarization misattributes a line as readily as ASR mishears a word.
    await correct(evidenceId, [{ id: lines[1]!.id, speaker: 'speaker_2' }]);
    let after = (await readNote(evidenceId)).json();
    expect(after.transcript[1].speaker).toBe('speaker_2');
    expect(after.transcript[1].original_speaker).toBe('speaker_1');
    // The words were never sent and must not have moved.
    expect(after.transcript[1].content).toBe('i disagree');

    await correct(evidenceId, [{ id: lines[0]!.id, speaker: null }]);
    after = (await readNote(evidenceId)).json();
    expect(after.transcript[0].speaker).toBeNull();
  });

  it('refuses to empty a line', async () => {
    const { evidenceId, lines } = await transcribedNote();
    // Removing what was said is a deletion of evidence (§19.5), not an edit — and it would
    // silently pull every later timestamp out of alignment with the audio.
    const response = await correct(evidenceId, [{ id: lines[0]!.id, content: '   ' }]);
    expect(response.statusCode).toBe(400);
    expect((await readNote(evidenceId)).json().transcript).toHaveLength(2);
  });

  it('applies nothing when one segment does not belong to the note', async () => {
    const mine = await transcribedNote();
    const other = await transcribedNote();

    const response = await correct(mine.evidenceId, [
      { id: mine.lines[0]!.id, content: 'this one is fine' },
      { id: other.lines[0]!.id, content: 'this one is not mine' },
    ]);

    expect(response.statusCode).toBe(404);
    // All or nothing. A partial success would tell the caller which ids exist, which is the
    // probe §8.4 exists to prevent — and would leave half an editing pass applied.
    expect((await readNote(mine.evidenceId)).json().transcript[0].content).toBe(
      'we are moving to postgres eighteen',
    );
  });

  it('is invisible to another tenant', async () => {
    const { evidenceId, lines } = await transcribedNote();
    const response = await correct(
      evidenceId,
      [{ id: lines[0]!.id, content: 'bob was here' }],
      bobToken,
      crypto.randomUUID(),
      SEED.bob.organizationId,
    );
    // The same 404 an id that was never issued would produce (§8.4).
    expect(response.statusCode).toBe(404);
    expect((await readNote(evidenceId)).json().transcript[0].content).toBe(
      'we are moving to postgres eighteen',
    );
  });

  it('replaying the same command does not apply it twice', async () => {
    const { evidenceId, lines } = await transcribedNote();
    const commandId = crypto.randomUUID();
    const patch = [{ id: lines[0]!.id, content: 'said once' }];

    const first = await correct(evidenceId, patch, aliceToken, commandId);
    const second = await correct(evidenceId, patch, aliceToken, commandId);

    expect(first.json().status).toBe('accepted');
    expect(second.json().status).toBe('replayed');
    const after = (await readNote(evidenceId)).json();
    expect(after.transcript[0].content).toBe('said once');
    // A replay must not turn the first correction's own original into the "model" version.
    expect(after.transcript[0].original_content).toBe('we are moving to postgres eighteen');
  });

  it('makes the note findable by the corrected words, not the misheard ones', async () => {
    const { evidenceId, lines } = await transcribedNote([
      { start: 0, end: 2, text: 'the quorum sensor is miscalibrated' },
    ]);
    await correct(evidenceId, [
      { id: lines[0]!.id, content: 'the quantum sensor is miscalibrated' },
    ]);

    const search = async (term: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/search',
        headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
        payload: { query: term, space_ids: [SPACE], limit: 20 },
      });
      return (response.json().hits as { evidence_id: string }[]).map((hit) => hit.evidence_id);
    };

    // `search_vector` is generated from `content` (migration 0004), so full-text retrieval
    // follows a correction with no job in between. That is what this asserts.
    expect(await search('quantum')).toContain(evidenceId);
    expect(await search('quorum')).not.toContain(evidenceId);
  });

  it('queues the corrected lines to be embedded again', async () => {
    const { evidenceId, lines } = await transcribedNote();
    const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

    // Pretend the embedding already landed, which is what makes the reset observable.
    await withTenantTransaction(db.appPool, ctx, async (client) => {
      await client.query(
        `UPDATE document_segments SET embedded_at = now() WHERE evidence_id = $1`,
        [evidenceId],
      );
    });

    // Applying the transcript already enqueued one embed job covering every line. This test is
    // about the job the correction adds, so the count before it is the baseline.
    const embedJobsFor = (segmentId: string) =>
      withTenantTransaction(db.appPool, ctx, async (client) => {
        const { rows } = await client.query<{ payload: { segments: { segment_id: string }[] } }>(
          `SELECT payload FROM ai_jobs
            WHERE job_type = 'embed'
              AND payload -> 'segments' @> jsonb_build_array(
                    jsonb_build_object('segment_id', $1::text))
            ORDER BY created_at`,
          [segmentId],
        );
        return rows;
      });
    const before = await embedJobsFor(lines[0]!.id);

    await correct(evidenceId, [{ id: lines[0]!.id, content: 'a different sentence' }]);

    const state = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const unembedded = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM document_segments
          WHERE evidence_id = $1 AND embedded_at IS NULL`,
        [evidenceId],
      );
      const queued = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM outbox_jobs
          WHERE job_type = 'transcript.reembed' AND payload ->> 'evidence_id' = $1`,
        [evidenceId],
      );
      return { unembedded: unembedded.rows[0]!.count, queued: queued.rows[0]!.count };
    });

    // Only the corrected line. A vector describing words nobody said any more would keep the
    // note findable by them, which is the failure this guards.
    expect(state.unembedded).toBe('1');
    expect(state.queued).toBe('1');

    const { transcriptReembedHandler } =
      await import('../../services/brain-worker/src/handlers/transcript-reembed.js');
    await withTenantTransaction(db.appPool, ctx, async (client) => {
      await transcriptReembedHandler(client, {
        id: crypto.randomUUID(),
        organizationId: ORG,
        spaceId: SPACE,
        jobType: 'transcript.reembed',
        payload: { evidence_id: evidenceId },
        attempts: 1,
        maxAttempts: 3,
        traceId: null,
      });
    });

    const after = await embedJobsFor(lines[0]!.id);
    expect(after).toHaveLength(before.length + 1);
    // The new job carries the corrected line and not the one nobody touched — re-embedding a
    // whole transcript because one word changed is work nobody asked for.
    expect(after.at(-1)!.payload.segments).toHaveLength(1);
  });

  it('a later model transcript will not overwrite a person', async () => {
    const { evidenceId, lines } = await transcribedNote();
    await correct(evidenceId, [{ id: lines[0]!.id, content: 'what was actually said' }]);

    // The sequence that would arise from re-transcribing after an operator changes models.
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

    const job = await leaseTranscribeJob(evidenceId);
    const completed = await app.inject({
      method: 'POST',
      url: `/v1/workers/jobs/${job.id}/complete`,
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      payload: {
        model_id: 'faster-whisper/large-v3',
        output: {
          language: 'en',
          language_confidence: 0.99,
          duration_seconds: 4,
          speaker_count: 0,
          text: 'a better guess',
          segments: [{ start: 0, end: 4, text: 'a better guess' }],
        },
      },
    });

    // Refused rather than applied. A person's reading of a recording outranks a model's
    // (§3.4), and the rebuild-on-completion path would otherwise discard it silently.
    expect(completed.json().accepted).toBe(false);
    const after = (await readNote(evidenceId)).json();
    expect(after.transcript[0].content).toBe('what was actually said');
    expect(after.transcript).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Fase 5's gate — spoken words reach a context pack
// ---------------------------------------------------------------------------

describe('§27 Fase 5 — a voice note becomes evidence in a context pack', () => {
  it('carries a cited line from a recording into a compiled pack', async () => {
    const { evidenceId, lines } = await transcribedNote([
      { start: 0, end: 3, text: 'the client budget is fixed at fifty thousand' },
    ]);

    const mission = await app.inject({
      method: 'POST',
      url: '/v1/missions',
      headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
      payload: {
        client_command_id: crypto.randomUUID(),
        space_id: SPACE,
        title: 'Ship the pilot',
        objective: 'Deliver the pilot within the agreed budget.',
      },
    });
    const missionId = mission.json().mission_id as string;

    /**
     * The step that was missing: a line of a transcript becomes a claim citing it.
     *
     * A context pack is compiled from claims and the evidence they cite, so this is the only
     * path by which something said out loud reaches an agent. Without it a recording is
     * searchable and nothing more.
     */
    const proposed = await app.inject({
      method: 'POST',
      url: '/v1/claims/proposals',
      headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
      payload: {
        client_command_id: crypto.randomUUID(),
        space_id: SPACE,
        mission_id: missionId,
        statement: 'The client budget is fixed at 50k.',
        claim_type: 'constraint',
        support: [
          {
            evidence_id: evidenceId,
            segment_id: lines[0]!.id,
            excerpt: lines[0]!.content,
          },
        ],
      },
    });
    expect(proposed.statusCode).toBe(201);
    expect(proposed.json().review_state).toBe('proposed');
    expect(proposed.json().support_count).toBe(1);
    const claimId = proposed.json().claim_id as string;

    // §3.4 — a person accepts. The claim is nowhere near a context pack until this happens.
    const accepted = await app.inject({
      method: 'POST',
      url: `/v1/claims/${claimId}/accept`,
      headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
      payload: { client_command_id: crypto.randomUUID() },
    });
    expect(accepted.statusCode).toBe(200);

    const pack = await app.inject({
      method: 'POST',
      url: '/v1/context/compile',
      headers: { ...asUser(aliceToken), 'content-type': 'application/json' },
      payload: {
        mission_id: missionId,
        space_ids: [SPACE],
        consumer: { type: 'claude' },
      },
    });
    expect(pack.statusCode).toBe(200);

    const claims = pack.json().context.verified_claims as {
      id: string;
      statement: string;
      citations: { evidence_id: string; segment_id: string | null }[];
    }[];
    const inPack = claims.find((claim) => claim.id === claimId);
    expect(inPack).toBeDefined();
    expect(inPack!.statement).toBe('The client budget is fixed at 50k.');
    // The citation points at the seconds of audio the claim came from, not at the whole note.
    // And says where the recording came from (ADR 0024): the person, on their own device.
    expect(inPack!.citations).toContainEqual({
      evidence_id: evidenceId,
      segment_id: lines[0]!.id,
      source_type: 'device',
    });
  });
});

describe('ADR 0022 — a voice note is offered for review like a typed one', () => {
  const ctx = () => ({ userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] });

  async function runTranscriptExtract(evidenceId: string): Promise<void> {
    const queued = await withTenantTransaction(db.appPool, ctx(), async (client) => {
      const { rows } = await client.query<{ id: string; payload: unknown }>(
        `SELECT id, payload FROM outbox_jobs
          WHERE job_type = 'transcript.extract' AND payload ->> 'evidence_id' = $1`,
        [evidenceId],
      );
      return rows;
    });
    // One per applied transcript, enqueued whether or not extraction is on: the switch is
    // brain-worker's, not the server's.
    expect(queued).toHaveLength(1);

    const { transcriptExtractHandler } =
      await import('../../services/brain-worker/src/handlers/transcript-extract.js');
    await withTenantTransaction(db.appPool, ctx(), async (client) => {
      await transcriptExtractHandler(client, {
        id: queued[0]!.id,
        organizationId: ORG,
        spaceId: SPACE,
        jobType: 'transcript.extract',
        payload: queued[0]!.payload,
        attempts: 1,
        maxAttempts: 3,
        traceId: null,
      });
    });
  }

  const extractJobsFor = (evidenceId: string) =>
    withTenantTransaction(db.appPool, ctx(), async (client) => {
      const { rows } = await client.query<{
        payload: { segments: { segment_id: string; text: string; speaker: string | null }[] };
        sensitivity: string;
      }>(
        `SELECT j.payload, j.sensitivity FROM ai_jobs j
          WHERE j.job_type = 'extract_claims'
            AND EXISTS (SELECT 1 FROM document_segments s
                         WHERE s.evidence_id = $1
                           AND j.payload -> 'segments' @> jsonb_build_array(
                                 jsonb_build_object('segment_id', s.id::text)))`,
        [evidenceId],
      );
      return rows;
    });

  it('sends nothing to a model while extraction is off', async () => {
    const previous = process.env.ROBBIE_EXTRACTION_ENABLED;
    delete process.env.ROBBIE_EXTRACTION_ENABLED;
    try {
      const { evidenceId } = await transcribedNote();
      await runTranscriptExtract(evidenceId);
      expect(await extractJobsFor(evidenceId)).toHaveLength(0);
    } finally {
      if (previous !== undefined) process.env.ROBBIE_EXTRACTION_ENABLED = previous;
    }
  });

  it('queues the transcript lines for extraction, redacted, at the note sensitivity', async () => {
    const previous = process.env.ROBBIE_EXTRACTION_ENABLED;
    process.env.ROBBIE_EXTRACTION_ENABLED = '1';
    const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    try {
      const { evidenceId, lines } = await transcribedNote([
        {
          start: 0,
          end: 2,
          text: 'the supplier pays the contractor before the twentieth',
          speaker: 'speaker_1',
        },
        { start: 2, end: 4, text: `the deploy key is ${key}`, speaker: 'speaker_2' },
      ]);
      await runTranscriptExtract(evidenceId);

      const jobs = await extractJobsFor(evidenceId);
      expect(jobs).toHaveLength(1);
      const sent = jobs[0]!.payload.segments;
      // Who said each line travels with it, so one voice's "I" is not read as another's.
      expect(sent.map((segment) => segment.speaker)).toEqual(['speaker_1', 'speaker_2']);

      // A label is text a person can type when correcting the transcript, so a secret in it
      // is redacted on the way out like one in the words.
      await correct(evidenceId, [{ id: lines[1]!.id, speaker: `ops ${key}` }]);
      await withTenantTransaction(db.appPool, ctx(), async (client) => {
        await client.query(
          `DELETE FROM ai_jobs WHERE job_type = 'extract_claims'
             AND payload -> 'segments' @> jsonb_build_array(
                   jsonb_build_object('segment_id', $1::text))`,
          [lines[0]!.id],
        );
      });
      const { enqueueClaimExtraction } =
        await import('../../services/brain-worker/src/extraction.js');
      await withTenantTransaction(db.appPool, ctx(), async (client) => {
        await enqueueClaimExtraction(
          client,
          {
            id: crypto.randomUUID(),
            organizationId: ORG,
            spaceId: SPACE,
            jobType: 'transcript.extract',
            payload: { evidence_id: evidenceId },
            attempts: 1,
            maxAttempts: 3,
            traceId: null,
          },
          evidenceId,
        );
      });
      const relabelled = (await extractJobsFor(evidenceId))[0]!.payload.segments[1]!.speaker;
      expect(relabelled).not.toContain(key);
      expect(relabelled).toContain('[REDACTED:aws_access_key]');
      expect(sent.map((segment) => segment.segment_id)).toEqual(lines.map((line) => line.id));
      expect(sent[0]!.text).toBe('the supplier pays the contractor before the twentieth');
      // A secret spoken aloud is still a secret: the model sees the redacted line (ADR 0021).
      expect(sent[1]!.text).not.toContain(key);
      expect(sent[1]!.text).toContain('[REDACTED:aws_access_key]');
      // And the job carries the note's sensitivity, raised by the secret, so §15.2 routing
      // keeps it on a worker allowed to see it.
      const sensitivity = await withTenantTransaction(db.appPool, ctx(), async (client) => {
        const { rows } = await client.query<{ sensitivity: string }>(
          'SELECT sensitivity FROM evidence WHERE id = $1',
          [evidenceId],
        );
        return rows[0]!.sensitivity;
      });
      expect(jobs[0]!.sensitivity).toBe(sensitivity);
    } finally {
      if (previous === undefined) delete process.env.ROBBIE_EXTRACTION_ENABLED;
      else process.env.ROBBIE_EXTRACTION_ENABLED = previous;
    }
  });
});
