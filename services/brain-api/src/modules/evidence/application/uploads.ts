import type { Pool } from 'pg';
import { OBJECT_LOCK_KEY_SQL, withTenantTransaction } from '@robbie-brain/db';
import type { UploadSession } from '@robbie-brain/contracts';
import { executeCommand } from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import { badRequest, conflict, notFound } from '../../../platform/problem.js';
import type { ObjectStore } from '../../../platform/object-store.js';
import {
  createAudioCaptureHandler,
  type CreateAudioCapturePayload,
} from './create-audio-capture.js';

/**
 * Resumable upload sessions (spec §17.2, §17.3).
 *
 * The protocol is deliberately dull: declare, append at explicit offsets, complete. Nothing
 * here is streamed into the database and nothing is buffered whole in memory — a chunk lands
 * on disk and the row records how far the file got.
 *
 * The interesting requirement is §17.3: a client whose network dropped must resume rather than
 * restart. That has two consequences that shape everything below. Offsets are supplied by the
 * client and verified by the server, so a re-sent chunk overwrites itself instead of
 * appending twice. And the byte count of record is the one on disk, not the one in the row —
 * a crash between the write and the update would otherwise leave a client resuming from a
 * position the file has already passed.
 */

/**
 * Chunk ceiling. Small enough that a failed chunk is cheap to re-send on a phone, large
 * enough that a two-minute note is a handful of requests rather than dozens.
 */
export const MAX_CHUNK_BYTES = 1024 * 1024;

/** A minute of Opus is roughly 500 KB; this is hours, and it bounds what one session can cost. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export interface UploadContext {
  userId: string;
  organizationId: string;
  spaceIds: readonly string[];
}

export interface CreateUploadInput {
  spaceId: string;
  kind: 'audio' | 'image' | 'file';
  mediaType: string;
  byteSize: number;
  contentHash?: string;
  title?: string;
  sensitivity?: 'public' | 'internal' | 'confidential' | 'secret';
  missionId?: string;
  language?: string;
  diarize?: boolean;
  maxSpeakers?: number;
  occurredAt?: string;
  durationMs?: number;
  deviceId?: string;
}

interface SessionRow {
  id: string;
  organization_id: string;
  space_id: string;
  kind: string;
  media_type: string;
  title: string | null;
  declared_bytes: string;
  received_bytes: string;
  declared_hash: string | null;
  storage_key: string;
  status: string;
  intent: Record<string, unknown>;
  sensitivity: 'public' | 'internal' | 'confidential' | 'secret';
  evidence_id: string | null;
  created_by: string;
  device_id: string | null;
  expires_at: string;
}

export async function createUpload(
  pool: Pool,
  ctx: UploadContext,
  input: CreateUploadInput,
): Promise<UploadSession> {
  if (input.byteSize > MAX_UPLOAD_BYTES) {
    throw badRequest(`An upload may not exceed ${MAX_UPLOAD_BYTES} bytes.`);
  }

  return withTenantTransaction(pool, ctx, async (client) => {
    // Checked again when the last byte lands. Asked here as well so that a mission which is not
    // there is an answer now, not after a long recording has been sent for nothing.
    await requireInSpace(
      client,
      { organizationId: ctx.organizationId, spaceId: input.spaceId },
      'missions',
      input.missionId,
    );
    const { rows } = await client.query<SessionRow>(
      `INSERT INTO upload_sessions (organization_id, space_id, kind, media_type, title,
                                    declared_bytes, declared_hash, storage_key, intent,
                                    sensitivity, created_by, device_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,gen_random_uuid()::text,$8,$9,$10,$11)
       RETURNING *`,
      [
        ctx.organizationId,
        input.spaceId,
        input.kind,
        input.mediaType,
        input.title ?? null,
        input.byteSize,
        input.contentHash ?? null,
        JSON.stringify({
          ...(input.missionId ? { mission_id: input.missionId } : {}),
          ...(input.language ? { language: input.language } : {}),
          ...(input.diarize ? { diarize: true } : {}),
          ...(input.maxSpeakers ? { max_speakers: input.maxSpeakers } : {}),
          ...(input.occurredAt ? { occurred_at: input.occurredAt } : {}),
          ...(input.durationMs ? { duration_ms: input.durationMs } : {}),
        }),
        input.sensitivity ?? 'internal',
        ctx.userId,
        input.deviceId ?? null,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('Failed to open an upload session');
    return toSession(row, 0);
  });
}

export async function getUpload(
  pool: Pool,
  ctx: UploadContext,
  uploadId: string,
): Promise<UploadSession> {
  const row = await loadSession(pool, ctx, uploadId);
  return toSession(row, Number(row.received_bytes));
}

/**
 * Append one chunk, and complete the session when the last byte lands.
 *
 * Completion happens here rather than in a separate call because the server already knows the
 * declared size: requiring a client to announce that it has finished adds a round trip and a
 * state where the bytes are all present but the evidence does not exist, which is exactly the
 * state a dropped connection would strand a note in.
 */
export async function appendChunk(
  pool: Pool,
  store: ObjectStore,
  ctx: UploadContext,
  uploadId: string,
  offset: number,
  chunk: Buffer,
  meta: { requestId?: string; traceId?: string },
): Promise<UploadSession> {
  if (chunk.length === 0) throw badRequest('A chunk must carry at least one byte.');
  if (chunk.length > MAX_CHUNK_BYTES) {
    throw badRequest(`A chunk may not exceed ${MAX_CHUNK_BYTES} bytes.`);
  }

  const session = await loadSession(pool, ctx, uploadId);

  if (session.status === 'completed') {
    // Not an error. A client that lost the response to its final chunk retries it, and the
    // right answer to "I sent this already" is the result of the first time (§10.4).
    return toSession(session, Number(session.declared_bytes));
  }
  if (session.status !== 'open') {
    throw conflict(`Upload session is ${session.status}.`);
  }
  if (new Date(session.expires_at).getTime() < Date.now()) {
    throw conflict('Upload session has expired. Start a new one.');
  }

  const declared = Number(session.declared_bytes);
  if (offset + chunk.length > declared) {
    throw badRequest(
      `Chunk would write ${offset + chunk.length} bytes into a ${declared}-byte upload.`,
    );
  }

  // The file is the record of how far this got, not the row: a crash between the two would
  // otherwise leave a resuming client writing over bytes that are already there.
  let received: number;
  try {
    received = await store.appendChunk(session.storage_key, offset, chunk);
  } catch (error) {
    if (error instanceof RangeError) throw badRequest(error.message);
    throw error;
  }

  await withTenantTransaction(pool, ctx, async (client) => {
    await client.query(
      'UPDATE upload_sessions SET received_bytes = $2, updated_at = now() WHERE id = $1',
      [uploadId, received],
    );
  });

  if (received < declared) return toSession(session, received);

  return completeUpload(pool, store, ctx, session, meta);
}

async function completeUpload(
  pool: Pool,
  store: ObjectStore,
  ctx: UploadContext,
  session: SessionRow,
  meta: { requestId?: string; traceId?: string },
): Promise<UploadSession> {
  const { contentHash, byteSize } = await store.finalize(session.storage_key);

  // A declared digest that does not match is a truncated, reordered or corrupted upload. It is
  // caught here, where the answer is "send it again", rather than at playback.
  if (session.declared_hash && session.declared_hash !== contentHash) {
    await withTenantTransaction(pool, ctx, async (client) => {
      await client.query("UPDATE upload_sessions SET status = 'aborted' WHERE id = $1", [
        session.id,
      ]);
    });
    throw badRequest('Uploaded bytes do not match the declared content_hash.');
  }

  const intent = session.intent ?? {};
  const payload: CreateAudioCapturePayload = {
    uploadId: session.id,
    contentHash,
    byteSize,
    mediaType: session.media_type,
    ...(session.title ? { title: session.title } : {}),
    sensitivity: session.sensitivity,
    ...(typeof intent.mission_id === 'string' ? { missionId: intent.mission_id } : {}),
    ...(typeof intent.language === 'string' ? { language: intent.language } : {}),
    ...(intent.diarize === true ? { diarize: true } : {}),
    ...(typeof intent.max_speakers === 'number' ? { maxSpeakers: intent.max_speakers } : {}),
    ...(typeof intent.occurred_at === 'string' ? { occurredAt: intent.occurred_at } : {}),
    ...(typeof intent.duration_ms === 'number' ? { durationMs: intent.duration_ms } : {}),
  };

  if (session.kind !== 'audio') {
    throw badRequest(`Upload kind '${session.kind}' has no completion handler yet.`);
  }

  /**
   * The upload id is the idempotency key (§10.4).
   *
   * It is the right one precisely because it is not chosen per attempt: two clients racing the
   * final chunk of the same session, or one client retrying it, both arrive here with the same
   * key and the second gets the first one's result instead of a second note.
   */
  const output = await executeCommand(
    pool,
    {
      clientCommandId: session.id,
      commandType: 'capture.audio',
      organizationId: session.organization_id,
      spaceId: session.space_id,
      actor: { type: 'user', id: session.created_by, deviceId: session.device_id },
      payload,
      ...(meta.requestId ? { requestId: meta.requestId } : {}),
      ...(meta.traceId ? { traceId: meta.traceId } : {}),
    },
    async (client, input) => {
      // The file was placed before this transaction. A deleted note with the same bytes may
      // have had it removed in between; the sender still has them, and sends them again.
      await client.query(`SELECT pg_advisory_xact_lock_shared(${OBJECT_LOCK_KEY_SQL})`, [
        contentHash,
      ]);
      if ((await store.byteSize(contentHash)) === null) {
        throw conflict('The upload did not finish. Send it again.');
      }
      const captured = await createAudioCaptureHandler(client, input);
      // With the capture, not after it: the note could be deleted in between.
      await client.query(
        `UPDATE upload_sessions
           SET status = 'completed', evidence_id = $2, completed_at = now(), updated_at = now()
         WHERE id = $1`,
        [session.id, captured.result.evidenceId],
      );
      return captured;
    },
  );

  return {
    upload_id: session.id,
    space_id: session.space_id,
    status: 'completed',
    byte_size: Number(session.declared_bytes),
    received_bytes: byteSize,
    max_chunk_bytes: MAX_CHUNK_BYTES,
    expires_at: session.expires_at,
    evidence_id: output.result.evidenceId,
    ingest_state: output.result.ingestState as UploadSession['ingest_state'],
  };
}

async function loadSession(pool: Pool, ctx: UploadContext, uploadId: string): Promise<SessionRow> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<SessionRow>('SELECT * FROM upload_sessions WHERE id = $1', [
      uploadId,
    ]);
    // RLS already scoped this. A session in another tenant and a session that never existed
    // are the same answer, because telling them apart tells a caller which ids exist (§8.4).
    const row = rows[0];
    if (!row) throw notFound();
    return row;
  });
}

function toSession(row: SessionRow, received: number): UploadSession {
  return {
    upload_id: row.id,
    space_id: row.space_id,
    status: row.status as UploadSession['status'],
    byte_size: Number(row.declared_bytes),
    received_bytes: received,
    max_chunk_bytes: MAX_CHUNK_BYTES,
    expires_at: row.expires_at,
    ...(row.evidence_id ? { evidence_id: row.evidence_id } : {}),
  };
}
