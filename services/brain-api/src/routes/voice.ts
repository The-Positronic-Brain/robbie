import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import {
  AudioEvidenceDetail,
  AudioEvidenceList,
  CorrectTranscriptBody,
  CreateUploadBody,
  ProblemDetails,
  RereadCorrectedBody,
  RereadCorrectedResult,
  TranscriptCorrectionResult,
  UploadSession,
} from '@robbie-brain/contracts';
import { badRequest, forbidden, notFound } from '../platform/problem.js';
import { isUser } from '../modules/identity/domain/principal.js';
import type { ObjectStore } from '../platform/object-store.js';
import {
  MAX_CHUNK_BYTES,
  appendChunk,
  createUpload,
  getUpload,
} from '../modules/evidence/application/uploads.js';
import {
  getAudioEvidence,
  listAudioEvidence,
  resolveAudioObject,
} from '../modules/evidence/application/audio-queries.js';
import { correctTranscriptHandler } from '../modules/evidence/application/correct-transcript.js';
import { rereadCorrectedNotes } from '../modules/evidence/application/reread-corrected.js';
import { executeCommand } from '../modules/journal/application/command-bus.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';

/**
 * Voice notes (spec §2.2, §2.3, §17.2, §18).
 *
 * Two halves. Uploads are the resumable session protocol of §17.2 — the same one the mobile
 * clients will use, built here because the desktop and web recorders need it first. Reads are
 * what an interface needs to show a note before, during and after transcription: a note is
 * playable the moment its upload completes, and the words arrive later.
 */

interface VoiceDeps {
  pool: Pool;
  store: ObjectStore;
  broadcaster: Broadcaster;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUser(request: { ctx: { principal: unknown; organizationId: string | null } }) {
  const principal = request.ctx.principal;
  if (!principal || typeof principal !== 'object' || !isUser(principal as never)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { user: principal as { userId: string; deviceId: string | null }, organizationId };
}

/**
 * The space an id-addressed upload or recording belongs to.
 *
 * Migration 0012's chicken-and-egg: `withTenantTransaction` needs the space up front, and
 * finding it needs a transaction. `resolve_object_space` is the narrow SECURITY DEFINER
 * resolver for exactly that, constrained to spaces the caller can already reach — so an id in
 * another tenant produces no row, and the caller sees the same 404 as an id that was never
 * issued (§8.4).
 *
 * There is no fallback to "every space this session can see". §3.6 has no implicit scope, and
 * a read that quietly widens its own is how one becomes normal.
 */
async function spaceOf(
  pool: Pool,
  organizationId: string,
  userId: string,
  objectType: 'upload_session' | 'evidence',
  id: string,
): Promise<string> {
  return withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ space_id: string }>(
      'SELECT space_id FROM resolve_object_space($1, $2, $3, $4)',
      [userId, organizationId, objectType, id],
    );
    const row = rows[0];
    if (!row) throw notFound();
    return row.space_id;
  });
}

export async function registerVoiceRoutes(app: FastifyInstance, deps: VoiceDeps): Promise<void> {
  const { pool, store, broadcaster } = deps;

  /**
   * Raw bytes for chunk uploads.
   *
   * The limit is the chunk ceiling plus a small allowance, not the maximum upload size: a
   * whole recording is never in memory here, which is the entire reason the protocol is
   * chunked. Fastify's default JSON parser would otherwise reject the body outright.
   */
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_CHUNK_BYTES + 1024 },
    (_request, body, done) => done(null, body),
  );

  app.post(
    '/v1/uploads',
    {
      schema: {
        operationId: 'createUpload',
        description:
          'Open a resumable upload session (spec §17.2). Declare the size and media type; ' +
          'send the bytes with PATCH /v1/uploads/{id}.',
        body: CreateUploadBody,
        response: { 201: UploadSession, 400: ProblemDetails, 403: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as typeof CreateUploadBody.static;

      if (body.kind !== 'audio') {
        throw badRequest(
          `Upload kind '${body.kind}' is not implemented. Only 'audio' is available in this build.`,
        );
      }

      const session = await createUpload(
        pool,
        { userId: user.userId, organizationId, spaceIds: [body.space_id] },
        {
          spaceId: body.space_id,
          kind: 'audio',
          mediaType: body.media_type,
          byteSize: body.byte_size,
          ...(body.content_hash !== undefined ? { contentHash: body.content_hash } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.duration_ms !== undefined ? { durationMs: body.duration_ms } : {}),
          ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
          ...(body.mission_id !== undefined ? { missionId: body.mission_id } : {}),
          ...(body.language !== undefined ? { language: body.language } : {}),
          ...(body.diarize !== undefined ? { diarize: body.diarize } : {}),
          ...(body.max_speakers !== undefined ? { maxSpeakers: body.max_speakers } : {}),
          ...(body.occurred_at !== undefined ? { occurredAt: body.occurred_at } : {}),
          ...(user.deviceId ? { deviceId: user.deviceId } : {}),
        },
      );

      void reply.code(201);
      return session;
    },
  );

  app.get(
    '/v1/uploads/:id',
    {
      schema: {
        operationId: 'getUpload',
        description:
          'How far an upload got. A client resuming after a dropped connection continues ' +
          'from received_bytes (spec §17.3).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        response: { 200: UploadSession, 404: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const { id } = request.params as { id: string };
      const spaceId = await spaceOf(pool, organizationId, user.userId, 'upload_session', id);
      return getUpload(pool, { userId: user.userId, organizationId, spaceIds: [spaceId] }, id);
    },
  );

  app.patch(
    '/v1/uploads/:id',
    {
      schema: {
        operationId: 'uploadChunk',
        description:
          'Append one chunk at an explicit offset. The session completes into evidence when ' +
          'the declared size is reached. Re-sending a chunk is safe (spec §10.4, §17.3).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        querystring: Type.Object({ offset: Type.Integer({ minimum: 0 }) }),
        response: {
          200: UploadSession,
          400: ProblemDetails,
          404: ProblemDetails,
          409: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const { id } = request.params as { id: string };
      const { offset } = request.query as { offset: number };
      const chunk = request.body;

      if (!Buffer.isBuffer(chunk)) {
        throw badRequest('Send the chunk as application/octet-stream.');
      }

      const spaceId = await spaceOf(pool, organizationId, user.userId, 'upload_session', id);

      return appendChunk(
        pool,
        store,
        { userId: user.userId, organizationId, spaceIds: [spaceId] },
        id,
        offset,
        chunk,
        { requestId: request.ctx.requestId, traceId: request.ctx.traceId },
      );
    },
  );

  app.get(
    '/v1/evidence/audio',
    {
      schema: {
        operationId: 'listAudioEvidence',
        description: 'Voice notes in the given spaces, newest first.',
        querystring: Type.Object({
          space_ids: Type.String({
            description: 'Comma-separated. Spec §3.6 — no implicit scope.',
          }),
          mission_id: Type.Optional(Type.String({ format: 'uuid' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
        response: { 200: AudioEvidenceList, 400: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const query = request.query as { space_ids: string; mission_id?: string; limit?: number };
      const spaceIds = query.space_ids.split(',').filter(Boolean);
      if (spaceIds.length === 0) {
        throw badRequest('space_ids is required. There is no implicit scope (spec §3.6).');
      }
      // Anything else would reach the tenant context, which refuses it as a server fault.
      if (!spaceIds.every((id) => UUID_RE.test(id))) {
        throw badRequest('`space_ids` must be a comma-separated list of ids.');
      }

      return listAudioEvidence(
        pool,
        { userId: user.userId, organizationId, spaceIds },
        {
          spaceIds,
          ...(query.mission_id ? { missionId: query.mission_id } : {}),
          ...(query.limit ? { limit: query.limit } : {}),
        },
      );
    },
  );

  app.get(
    '/v1/evidence/:id/audio',
    {
      schema: {
        operationId: 'getAudioEvidence',
        description: 'One voice note with its transcript, if it has been transcribed yet.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        response: { 200: AudioEvidenceDetail, 404: ProblemDetails },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const { id } = request.params as { id: string };
      const spaceId = await spaceOf(pool, organizationId, user.userId, 'evidence', id);
      return getAudioEvidence(
        pool,
        { userId: user.userId, organizationId, spaceIds: [spaceId] },
        id,
      );
    },
  );

  /**
   * The recording itself.
   *
   * No schema on the response: this streams bytes. The media type is the one recorded at
   * capture, and `Content-Disposition: inline` keeps a browser from offering to download a
   * note the person only wanted to play.
   */
  app.get(
    '/v1/evidence/:id/content',
    {
      schema: {
        operationId: 'getEvidenceContent',
        description: 'Stream the stored recording for playback.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        response: { 404: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const { id } = request.params as { id: string };

      const spaceId = await spaceOf(pool, organizationId, user.userId, 'evidence', id);
      const object = await resolveAudioObject(
        pool,
        { userId: user.userId, organizationId, spaceIds: [spaceId] },
        id,
      );
      if (!object) throw notFound();

      void reply
        .header('content-type', object.mediaType)
        .header('content-length', String(object.byteSize))
        .header('content-disposition', 'inline')
        // The bytes behind this URL never change. Who may read them does: a member is removed,
        // or the next person signs in on the same browser. A copy kept for a year answered
        // neither question, so a cached one is asked about every time.
        .header('cache-control', 'private, no-cache')
        .header('vary', 'authorization, x-robbie-organization');

      return reply.send(await deps.store.read(object.contentHash));
    },
  );
  /**
   * Correct a transcript (spec §3.9, §11.3, §18).
   *
   * A `PATCH` on the recording's transcript rather than on a segment: an editing pass is one
   * act of judgement over several lines, and one command per line would fill the journal with
   * keystrokes and hide the act.
   *
   * The recording is unreachable from here. Audio is content-addressed evidence; this endpoint
   * can only change the system's reading of it.
   */
  app.patch(
    '/v1/evidence/:id/transcript',
    {
      schema: {
        operationId: 'correctTranscript',
        description:
          'Correct the words or the speaker labels of a transcript. Keeps what the model ' +
          'produced, so a correction can be seen and undone (spec §3.9). Claims made from the ' +
          'old words are marked or put in doubt, never rewritten, and the note is read again ' +
          'when extraction is on (ADR 0028).',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: CorrectTranscriptBody,
        response: {
          200: TranscriptCorrectionResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);
      const { id } = request.params as { id: string };
      const body = request.body as typeof CorrectTranscriptBody.static;
      const spaceId = await spaceOf(pool, organizationId, user.userId, 'evidence', id);

      const output = await executeCommand(
        pool,
        {
          clientCommandId: body.client_command_id,
          commandType: 'transcript.correct',
          organizationId,
          spaceId,
          actor: { type: 'user', id: user.userId, deviceId: user.deviceId },
          payload: {
            evidenceId: id,
            segments: body.segments.map((segment) => ({
              id: segment.id,
              ...(segment.content !== undefined ? { content: segment.content } : {}),
              ...(segment.speaker !== undefined ? { speaker: segment.speaker } : {}),
            })),
          },
          requestId: request.ctx.requestId,
          traceId: request.ctx.traceId,
        },
        correctTranscriptHandler,
      );

      // §10.2 step 12 — after the commit, never inside it. Another window showing this note
      // learns the words changed the same way it learns anything else did.
      for (const change of output.published) {
        broadcaster.publish(organizationId, {
          sequence: change.sequence,
          eventType: change.eventType,
          spaceId: change.spaceId,
          payload: change.payload,
        });
      }

      return {
        evidence_id: id,
        command_id: output.commandId,
        status: output.status,
        corrected: output.result.corrected,
        reverted: output.result.reverted,
      };
    },
  );

  app.post(
    '/v1/evidence/reread-corrected',
    {
      schema: {
        operationId: 'rereadCorrectedNotes',
        description:
          'Bring claims up to date with notes that were corrected without them (ADR 0028): ' +
          'notes corrected before the server did this by itself, and notes whose new reading ' +
          'never arrived because extraction was off or failed. Marks what the corrections ' +
          'touch and queues one reading per note. People with write access only. Safe to repeat.',
        body: RereadCorrectedBody,
        response: {
          202: RereadCorrectedResult,
          400: ProblemDetails,
          403: ProblemDetails,
          404: ProblemDetails,
        },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as typeof RereadCorrectedBody.static;
      const { result, published } = await rereadCorrectedNotes(pool, {
        clientCommandId: body.client_command_id,
        organizationId,
        spaceId: body.space_id,
        actor: { type: 'user', id: user.userId, deviceId: user.deviceId },
        requestId: request.ctx.requestId,
        traceId: request.ctx.traceId,
      });
      for (const change of published) {
        broadcaster.publish(organizationId, {
          sequence: change.sequence,
          eventType: change.eventType,
          spaceId: change.spaceId,
          payload: change.payload,
        });
      }
      return reply.code(202).send(result);
    },
  );
}
