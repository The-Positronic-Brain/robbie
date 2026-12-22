import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { applyDerivedTitle, withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import { holdJobLease } from './lease-fence.js';
import { verifyClientSecret } from '@robbie-brain/domain';
import {
  EmbedJobOutput,
  ExtractClaimsJobOutput,
  ExtractEntitiesJobOutput,
  TitleNoteJobOutput,
  TranscribeJobOutput,
  type LeasedJob,
} from '@robbie-brain/contracts';
import { applyExtraction } from './apply-extraction.js';
import { applyEntityBackfill } from './entity-backfill.js';
import { applyTitle } from './apply-title.js';
import { badRequest, forbidden, notFound, unauthenticated } from '../../../platform/problem.js';
import type { Broadcaster } from '../../journal/infrastructure/broadcaster.js';
import {
  notifyIngestFailed,
  notifyTranscriptReady,
} from '../../attention/application/evidence-notifications.js';

/**
 * The server half of the compute worker protocol (spec §15.3, Epic G03/G04).
 *
 * Every function here is written from one assumption: the caller is outside the trust
 * boundary and may be compromised (§19.1, "worker comprometido"). So a worker can only ever
 * see the payload of a job it currently holds a lease on, can only complete a job it leased,
 * and cannot widen its own sensitivity ceiling.
 */

/**
 * Ordering is enforced in SQL now (migration 0016 clamps a worker's requested ceiling against
 * its principal's limit), so this is only a type here. Keeping the clamp in one place means
 * the two layers cannot disagree about which ceiling is higher.
 */
type Sensitivity = 'public' | 'internal' | 'confidential' | 'secret';

export interface AuthenticatedWorker {
  servicePrincipalId: string;
  organizationId: string;
  capabilities: readonly string[];
}

/** Client-credentials grant (§7.5). Never a reused human session. */
export async function authenticateClient(
  pool: Pool,
  clientId: string,
  clientSecret: string,
): Promise<AuthenticatedWorker> {
  return withSystemTransaction(pool, async (client) => {
    // Via the bootstrap resolver (migration 0016): at this point no tenant context exists —
    // resolving the tenant is precisely what this call is for — so a direct SELECT would be
    // filtered to nothing by RLS.
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      secret_hash: string;
      capabilities: string[];
      revoked_at: string | null;
    }>('SELECT * FROM resolve_service_principal($1)', [clientId]);
    const principal = rows[0];

    // An unknown client and a wrong secret must be indistinguishable, including in timing:
    // verifying against a dummy hash keeps the work comparable either way.
    const stored = principal?.secret_hash ?? 'scrypt$16384$00$00';
    const ok = verifyClientSecret(clientSecret, stored);

    if (!principal || !ok || principal.revoked_at) {
      throw unauthenticated('Invalid client credentials.');
    }

    return {
      servicePrincipalId: principal.id,
      organizationId: principal.organization_id,
      capabilities: principal.capabilities ?? [],
    };
  });
}

/**
 * Register a worker process (§15.3 step 1–2).
 *
 * The requested ceiling is CLAMPED to what the service principal was granted, never taken at
 * face value. A worker that could declare `secret` would be able to route the owner's most
 * protected documents to itself simply by asking (§15.2).
 */
export async function registerWorker(
  pool: Pool,
  worker: AuthenticatedWorker,
  registration: {
    name: string;
    capabilities: readonly string[];
    sensitivityCeiling?: string;
    version?: string;
  },
): Promise<{ workerId: string; organizationId: string; sensitivityCeiling: Sensitivity }> {
  // Capabilities are intersected with what the principal is allowed to advertise, so a
  // worker cannot volunteer for job types it was never approved for.
  const capabilities =
    worker.capabilities.length > 0
      ? registration.capabilities.filter((c) => worker.capabilities.includes(c))
      : [...registration.capabilities];

  if (capabilities.length === 0) {
    throw forbidden('None of the requested capabilities are granted to this service principal.');
  }

  const requested = (registration.sensitivityCeiling ?? 'internal') as Sensitivity;

  return withSystemTransaction(pool, async (client) => {
    // The function clamps the ceiling against the principal's own limit and reads the
    // organization from the principal — neither is taken from the request (§15.2).
    const { rows } = await client.query<{ register_compute_worker: string | null }>(
      'SELECT register_compute_worker($1,$2,$3::jsonb,$4,$5)',
      [
        worker.servicePrincipalId,
        registration.name,
        JSON.stringify(capabilities),
        requested,
        registration.version ?? null,
      ],
    );
    const workerId = rows[0]?.register_compute_worker;
    if (!workerId) throw forbidden('This service principal cannot register a worker.');

    const granted = await client.query<{ ceiling: Sensitivity }>(
      'SELECT sensitivity_ceiling AS ceiling FROM compute_workers WHERE id = $1',
      [workerId],
    );
    return {
      workerId,
      organizationId: worker.organizationId,
      // Echoed after clamping, so a worker can see what it was actually granted rather than
      // assuming it got what it asked for.
      sensitivityCeiling: granted.rows[0]?.ceiling ?? 'internal',
    };
  });
}

export async function heartbeat(
  pool: Pool,
  worker: AuthenticatedWorker,
  workerId: string,
): Promise<void> {
  await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ worker_heartbeat: boolean }>(
      'SELECT worker_heartbeat($1,$2)',
      [workerId, worker.servicePrincipalId],
    );
    // A worker id belonging to someone else must look exactly like one that does not exist.
    if (!rows[0]?.worker_heartbeat) throw notFound();
  });
}

/**
 * Lease jobs (§15.3 step 3–4, §15.4).
 *
 * Three filters decide what a worker may take, and all three are in SQL rather than in the
 * caller's request:
 *
 *   1. the job's organization must match the worker's principal — §15.3, a worker registered
 *      by one organization cannot process another's memory;
 *   2. the job's required capability must be one the worker actually holds;
 *   3. the job's sensitivity must not exceed the worker's ceiling — §15.2's routing rule,
 *      enforced rather than trusted.
 */
export async function leaseJobs(
  pool: Pool,
  worker: AuthenticatedWorker,
  request: {
    workerId: string;
    capabilities: readonly string[];
    maxJobs?: number;
    leaseSeconds?: number;
  },
): Promise<LeasedJob[]> {
  const maxJobs = Math.min(request.maxJobs ?? 1, 10);
  const leaseSeconds = Math.min(Math.max(request.leaseSeconds ?? 300, 30), 3600);

  return withSystemTransaction(pool, async (client) => {
    // Capability intersection, organization matching and the sensitivity ceiling are all
    // enforced inside lease_ai_jobs (migration 0016) — the queue is installation-wide and a
    // job's space is unknown until it is claimed, so this cannot be a space-scoped query.
    const { rows } = await client.query<{
      id: string;
      job_type: string;
      payload: unknown;
      lease_until: string;
      attempts: number;
    }>('SELECT * FROM lease_ai_jobs($1,$2,$3::text[],$4,$5)', [
      request.workerId,
      worker.servicePrincipalId,
      request.capabilities,
      maxJobs,
      leaseSeconds,
    ]);

    return rows.map((row) => ({
      id: row.id,
      job_type: row.job_type,
      payload: row.payload,
      /**
       * A `transcribe` job needs the recording, and the recording is not something to put in a
       * queue row. The URL is relative and resolved against the worker's configured server, so
       * nothing here can point a credentialed worker at another host, and the endpoint behind
       * it re-checks the lease on every request.
       *
       * Deliberately not a pre-signed URL. This project just removed the last credential that
       * travelled in a query string (§17.2 tickets); putting one back for job inputs would
       * re-create the same leak into every proxy log, and the worker already has a token.
       */
      ...(row.job_type === 'transcribe'
        ? { input_urls: { audio: `/v1/workers/jobs/${row.id}/inputs/audio` } }
        : {}),
      lease_until: row.lease_until,
      attempt: row.attempts,
    }));
  });
}

/**
 * The bytes one leased job is allowed to read (spec §2.5, §8.4).
 *
 * A `transcribe` job cannot carry a recording in its payload, so the worker fetches it. Every
 * condition that makes that safe is checked here, at the moment of the request rather than at
 * lease time: the job is still leased, the lease has not expired, and it is leased to *this*
 * service principal. A worker that finished, crashed, or had its lease reclaimed loses access
 * the same instant the queue does.
 *
 * The evidence id is read from the job's own payload, never from the request, so a worker
 * cannot name a recording it was not given.
 */
export async function resolveJobInput(
  pool: Pool,
  worker: AuthenticatedWorker,
  jobId: string,
  name: string,
): Promise<{ contentHash: string; mediaType: string; byteSize: number }> {
  if (name !== 'audio') throw notFound();

  const job = await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      space_id: string;
      job_type: string;
      payload: { evidence_id?: string };
    }>('SELECT * FROM resolve_leased_job($1,$2,true)', [jobId, worker.servicePrincipalId]);
    return rows[0] ?? null;
  });

  // No lease, an expired lease, or someone else's job — all the same answer, because telling
  // them apart tells a caller which job ids exist (§8.4).
  if (!job || job.job_type !== 'transcribe') throw notFound();

  const evidenceId = job.payload.evidence_id;
  if (!evidenceId) throw notFound();

  const object = await withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: job.organization_id,
      spaceIds: [job.space_id],
      servicePrincipalId: worker.servicePrincipalId,
    },
    async (client) => {
      const { rows } = await client.query<{
        content_hash: string;
        media_type: string;
        byte_size: string;
      }>(
        `SELECT o.content_hash, o.media_type, o.byte_size
         FROM evidence e
         JOIN objects o ON o.space_id = e.space_id AND o.content_hash = e.content_hash
         WHERE e.id = $1 AND e.kind = 'audio' AND e.deleted_at IS NULL AND o.deleted_at IS NULL`,
        [evidenceId],
      );
      return rows[0] ?? null;
    },
  );

  if (!object) throw notFound();
  return {
    contentHash: object.content_hash,
    mediaType: object.media_type,
    byteSize: Number(object.byte_size),
  };
}

export async function completeJob(
  pool: Pool,
  worker: AuthenticatedWorker,
  jobId: string,
  completion: {
    output: unknown;
    modelId?: string;
    promptVersion?: string;
    durationMs?: number;
    confidence?: number;
  },
  /** For live delivery of the notifications this may raise (§5.1). Optional everywhere. */
  broadcaster?: Broadcaster,
): Promise<{ accepted: boolean }> {
  const job = await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      space_id: string;
      job_type: string;
      payload: { segments?: { segment_id: string }[]; dimensions?: number; evidence_id?: string };
      attempts: number;
      leased_by_worker: string | null;
    }>('SELECT * FROM resolve_leased_job($1,$2,true)', [jobId, worker.servicePrincipalId]);
    return rows[0] ?? null;
  });

  // No lease, an expired lease, or someone else's job — all the same answer, because telling
  // them apart tells a caller which job ids exist (§8.4).
  if (!job) throw notFound();

  if (job.job_type === 'transcribe') {
    return applyTranscribeResult(pool, job, worker, completion, broadcaster);
  }

  if (job.job_type === 'extract_claims') {
    // Entities are optional and only connect claims (ADR 0025): a malformed list is dropped,
    // not allowed to fail an extraction whose claims are valid.
    let output: unknown = completion.output;
    if (
      output !== null &&
      typeof output === 'object' &&
      'entities' in output &&
      !Value.Check(ExtractClaimsJobOutput, output)
    ) {
      const { entities: _dropped, ...withoutEntities } = output as Record<string, unknown>;
      if (Value.Check(ExtractClaimsJobOutput, withoutEntities)) output = withoutEntities;
    }
    if (!Value.Check(ExtractClaimsJobOutput, output)) {
      return recordFailure(
        pool,
        job,
        worker,
        'schema_validation_failed',
        'Result did not match the schema for an extract_claims job.',
        false,
      );
    }
    const outcome = await applyExtraction(
      pool,
      job as never,
      worker,
      (output as ExtractClaimsJobOutput).claims,
      { modelId: completion.modelId, promptVersion: completion.promptVersion },
      (output as ExtractClaimsJobOutput).entities ?? [],
    );
    await withSystemTransaction(pool, async (client) => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      await client.query('SELECT finish_ai_job($1,$2,$3,true,false,NULL,NULL,$4,$5,$6,$7::jsonb)', [
        job.id,
        worker.servicePrincipalId,
        job.attempts,
        completion.modelId ?? null,
        completion.promptVersion ?? null,
        completion.durationMs ?? null,
        JSON.stringify(outcome),
      ]);
    });
    return { accepted: true };
  }

  if (job.job_type === 'extract_entities') {
    if (!Value.Check(ExtractEntitiesJobOutput, completion.output)) {
      return recordFailure(
        pool,
        job,
        worker,
        'schema_validation_failed',
        'Result did not match the schema for an extract_entities job.',
        false,
      );
    }
    const outcome = await applyEntityBackfill(
      pool,
      job as never,
      worker,
      (completion.output as ExtractEntitiesJobOutput).entities,
    );
    await withSystemTransaction(pool, async (client) => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      await client.query('SELECT finish_ai_job($1,$2,$3,true,false,NULL,NULL,$4,$5,$6,$7::jsonb)', [
        job.id,
        worker.servicePrincipalId,
        job.attempts,
        completion.modelId ?? null,
        completion.promptVersion ?? null,
        completion.durationMs ?? null,
        JSON.stringify(outcome),
      ]);
    });
    return { accepted: true };
  }

  if (job.job_type === 'title_note') {
    if (!Value.Check(TitleNoteJobOutput, completion.output)) {
      return recordFailure(
        pool,
        job,
        worker,
        'schema_validation_failed',
        'Result did not match the schema for a title_note job.',
        false,
      );
    }
    // Model text is untrusted: `applyTitle` validates it and only ever fills `auto_title`.
    const outcome = await applyTitle(
      pool,
      job as never,
      worker,
      (completion.output as TitleNoteJobOutput).title,
    );
    await withSystemTransaction(pool, async (client) => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      await client.query('SELECT finish_ai_job($1,$2,$3,true,false,NULL,NULL,$4,$5,$6,$7::jsonb)', [
        job.id,
        worker.servicePrincipalId,
        job.attempts,
        completion.modelId ?? null,
        completion.promptVersion ?? null,
        completion.durationMs ?? null,
        JSON.stringify(outcome),
      ]);
    });
    return { accepted: true };
  }

  if (job.job_type !== 'embed') {
    throw badRequest(`Unsupported job type '${job.job_type}'.`);
  }

  if (!Value.Check(EmbedJobOutput, completion.output)) {
    return recordFailure(
      pool,
      job,
      worker,
      'schema_validation_failed',
      'Result did not match the schema for an embed job.',
      false,
    );
  }

  const output = completion.output as { embeddings: { segment_id: string; vector: number[] }[] };
  const requested = new Set((job.payload.segments ?? []).map((s) => s.segment_id));
  const dimensions = job.payload.dimensions ?? 384;

  for (const embedding of output.embeddings) {
    // A returned segment_id that was not in the job is either a bug or an attempt to write
    // a vector over a segment the worker was never shown.
    if (!requested.has(embedding.segment_id)) {
      return recordFailure(
        pool,
        job,
        worker,
        'segment_not_in_job',
        'Result referenced a segment that was not part of this job.',
        false,
      );
    }
    if (embedding.vector.length !== dimensions) {
      return recordFailure(
        pool,
        job,
        worker,
        'wrong_dimensions',
        `Expected ${dimensions}-dimensional vectors, got ${embedding.vector.length}.`,
        false,
      );
    }
    if (embedding.vector.some((v) => !Number.isFinite(v))) {
      return recordFailure(
        pool,
        job,
        worker,
        'non_finite_values',
        'Vector contained NaN or Infinity.',
        false,
      );
    }
  }

  // The write happens under the JOB's tenant context, not the worker's request — the worker
  // never chooses which space it writes into.
  await withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: job.organization_id,
      spaceIds: [job.space_id],
      servicePrincipalId: worker.servicePrincipalId,
    },
    async (client) => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      for (const embedding of output.embeddings) {
        await client.query(
          `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id,
                                           embedding)
           VALUES ($1,$2,$3,$4,$5::vector)
           ON CONFLICT (segment_id, model_id)
           DO UPDATE SET embedding = EXCLUDED.embedding, created_at = now()`,
          [
            embedding.segment_id,
            completion.modelId ?? 'unknown',
            job.organization_id,
            job.space_id,
            `[${embedding.vector.join(',')}]`,
          ],
        );
        await client.query('UPDATE document_segments SET embedded_at = now() WHERE id = $1', [
          embedding.segment_id,
        ]);
      }
    },
  );

  await withSystemTransaction(pool, async (client) => {
    // G08 — one row per attempt, recording which model and prompt produced what. Vectors are
    // not kept here: they are large, and the accepted ones already live in segment_embeddings.
    await holdJobLease(client, job, worker.servicePrincipalId);
    await client.query('SELECT finish_ai_job($1,$2,$3,true,false,NULL,NULL,$4,$5,$6,$7::jsonb)', [
      job.id,
      worker.servicePrincipalId,
      job.attempts,
      completion.modelId ?? null,
      completion.promptVersion ?? null,
      completion.durationMs ?? null,
      JSON.stringify({ embedded_segments: output.embeddings.length }),
    ]);
  });

  return { accepted: true };
}

/**
 * Apply a transcript (spec §18, §11.2, ADR 0018).
 *
 * The transcript is written as document segments, not as a new evidence version. That is §3.8
 * — originals separate from inferences: version 1 is the recording, and what a model heard in
 * it is parsed structure, which is exactly what `documents` and `document_segments` are for.
 *
 * The payoff is that nothing downstream needs to know audio exists. Search already ranks
 * segments and cites them, the context compiler already budgets them, and retraction already
 * reaches them. A transcript segment is a segment that additionally knows when it was said and
 * by which voice.
 *
 * Idempotent (§15.4): segments for the evidence are deleted and rebuilt, so a retry after a
 * partial failure converges instead of doubling the transcript.
 */
async function applyTranscribeResult(
  pool: Pool,
  job: {
    id: string;
    organization_id: string;
    space_id: string;
    payload: { evidence_id?: string };
    attempts: number;
    leased_by_worker: string | null;
  },
  worker: AuthenticatedWorker,
  completion: {
    output: unknown;
    modelId?: string;
    promptVersion?: string;
    durationMs?: number;
    confidence?: number;
  },
  broadcaster?: Broadcaster,
): Promise<{ accepted: boolean }> {
  if (!Value.Check(TranscribeJobOutput, completion.output)) {
    return recordFailure(
      pool,
      job,
      worker,
      'schema_validation_failed',
      'Result did not match the schema for a transcribe job.',
      false,
      broadcaster,
    );
  }

  const output = completion.output as typeof TranscribeJobOutput.static;
  const evidenceId = job.payload.evidence_id;
  if (!evidenceId) {
    return recordFailure(
      pool,
      job,
      worker,
      'missing_evidence_id',
      'The job carried no evidence_id to attach the transcript to.',
      false,
      broadcaster,
    );
  }

  // The write happens under the JOB's tenant context, not the worker's request — the worker
  // never chooses which space it writes into.
  const outcome = await withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: job.organization_id,
      spaceIds: [job.space_id],
      servicePrincipalId: worker.servicePrincipalId,
    },
    async (client): Promise<'applied' | 'gone' | 'corrected'> => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      const evidence = await client.query<{ id: string }>(
        // Locked before the segments, in the same order as a transcript correction and a model
        // title (correct-transcript.ts, apply-title.ts take the note row first), so the three
        // serialize on the note instead of deadlocking on note and segments in opposite order.
        `SELECT id FROM evidence
         WHERE id = $1 AND kind = 'audio' AND deleted_at IS NULL
         FOR UPDATE`,
        [evidenceId],
      );
      // Deleted between lease and completion, or never in this space. Either way there is
      // nothing to attach the transcript to, and RLS has already made the two indistinguishable.
      if (!evidence.rows[0]) return 'gone';

      /**
       * A person has corrected this transcript, and a person's reading of a recording outranks
       * a model's (§3.4).
       *
       * The rebuild below is a delete and re-insert, which is what makes a retry converge — and
       * which would also silently discard every correction if a second `transcribe` job ever
       * landed on the same recording. Nothing enqueues one today; the sequence that would is a
       * re-transcription after an operator changes models, and discovering this then would mean
       * discovering it as lost work. Refused permanently instead, with the reason on the job.
       */
      const edited = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM document_segments
          WHERE evidence_id = $1 AND deleted_at IS NULL AND edited_at IS NOT NULL`,
        [evidenceId],
      );
      if (Number(edited.rows[0]?.count ?? '0') > 0) return 'corrected';

      const rebuilt = await client.query('DELETE FROM document_segments WHERE evidence_id = $1', [
        evidenceId,
      ]);
      if (rebuilt.rowCount > 0) {
        // A reading of the segments just removed cites lines that are gone (ADR 0028).
        await client.query('UPDATE evidence SET text_version = text_version + 1 WHERE id = $1', [
          evidenceId,
        ]);
      }
      await client.query('DELETE FROM documents WHERE evidence_id = $1', [evidenceId]);

      const document = await client.query<{ id: string }>(
        `INSERT INTO documents (evidence_id, organization_id, space_id, parser, parser_version,
                                language)
         VALUES ($1,$2,$3,'transcript',$4,$5)
         RETURNING id`,
        [
          evidenceId,
          job.organization_id,
          job.space_id,
          completion.modelId ?? 'unknown',
          output.language ?? 'und',
        ],
      );
      const documentId = document.rows[0]?.id;
      if (!documentId) throw new Error('failed to create transcript document');

      // Character offsets into the transcript as a whole, alongside the millisecond offsets
      // into the audio. Both are needed: a citation points at a span of text, and playback
      // needs to know where in the recording that span was spoken.
      let offset = 0;
      let ordinal = 0;
      for (const segment of output.segments) {
        const content = segment.text.trim();
        if (!content) continue;
        const start = offset;
        offset += content.length + 1;
        await client.query(
          `INSERT INTO document_segments (organization_id, space_id, evidence_id, document_id,
                                          ordinal, content, start_offset, end_offset,
                                          token_count, start_ms, end_ms, speaker)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
                   -- A diarizer labels voices speaker_1, speaker_2. A label that scans as a
                   -- secret is not one of those, and would travel unclassified (ADR 0021).
                   CASE WHEN scan_secrets($12::text) IS NULL THEN $12::text END)`,
          [
            job.organization_id,
            job.space_id,
            evidenceId,
            documentId,
            ordinal,
            content,
            start,
            start + content.length,
            // The same rough proxy the text path uses, labelled as an estimate rather than
            // presented as a token count.
            Math.ceil(content.length / 4),
            Math.round(segment.start * 1000),
            Math.round(segment.end * 1000),
            segment.speaker ?? null,
          ],
        );
        ordinal += 1;
      }

      // A recording with no title of its own gets one from what it says, so no client has to show
      // "Untitled note". Deterministic (first sentence of the redacted text); a model title may
      // replace it later. Only `auto_title` is written, and only while `title` is null.
      if (ordinal > 0) await applyDerivedTitle(client, evidenceId, 'transcript');

      /**
       * What the transcript taught us about the recording, merged into the metadata the
       * recorder supplied. `transcript_confidence` is the model's own number and is stored as
       * such — the server's judgement is `review_state`, and these are not the same thing
       * (§3.4, §11.3).
       */
      await client.query(
        `UPDATE evidence
            SET ingest_state = 'segmented',
                ingest_error = NULL,
                metadata = metadata || $2::jsonb,
                updated_at = now()
          WHERE id = $1`,
        [
          evidenceId,
          JSON.stringify({
            ...(output.language !== null ? { language: output.language } : {}),
            speaker_count: output.speaker_count,
            // Kept on the note rather than only in the job's log: a person reading a
            // conversation that came back as one voice is owed the reason months later, and
            // `ai_jobs` is not where anyone looks (ADR 0018).
            ...(output.diarization_unavailable ? { diarization_unavailable: true } : {}),
            ...(output.duration_seconds !== null
              ? { duration_ms: Math.round(output.duration_seconds * 1000) }
              : {}),
            ...(typeof completion.durationMs === 'number'
              ? { transcribed_in_ms: completion.durationMs }
              : {}),
            // The decoder's own number, stored as such. §11.3 — the server's judgement is
            // `review_state`, and the two must not be confused for one another.
            ...(typeof completion.confidence === 'number'
              ? { transcript_confidence: completion.confidence }
              : {}),
            transcript_model: completion.modelId ?? null,
          }),
        ],
      );

      /**
       * Embed the transcript, so a voice note is findable by meaning and not only by the words
       * it happened to use (§11.2 step 8).
       *
       * The same enqueue `capture.index` performs for text. It is written twice rather than
       * shared because the two live in different services — this one is inside the trust
       * boundary and that one is brain-worker — and a package existing only to hold one SQL
       * string would be a worse dependency than the duplication.
       */
      if (ordinal > 0) {
        await client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability, trace_id)
           SELECT $1, $2, 'embed',
                  jsonb_build_object(
                    'segments', (
                      SELECT jsonb_agg(jsonb_build_object('segment_id', s.id, 'text', COALESCE(s.egress_text, s.content))
                                       ORDER BY s.ordinal)
                      FROM document_segments s
                      WHERE s.evidence_id = $3 AND s.deleted_at IS NULL
                    ),
                    'dimensions', 384
                  ),
                  e.sensitivity, 'embed', NULL
           FROM evidence e
           WHERE e.id = $3`,
          [job.organization_id, job.space_id, evidenceId],
        );

        // And offer what the note says for review, as a typed note is (ADR 0022). Through the
        // outbox rather than straight into `ai_jobs`: whether notes go to a model at all is
        // the operator's switch, and it is read in brain-worker, the one place that decides it
        // for typed and spoken notes alike.
        await client.query(
          `INSERT INTO outbox_jobs (organization_id, space_id, job_type, payload, trace_id)
           VALUES ($1, $2, 'transcript.extract', $3, NULL)`,
          [job.organization_id, job.space_id, JSON.stringify({ evidence_id: evidenceId })],
        );
      }

      return 'applied';
    },
  );

  if (outcome === 'corrected') {
    return recordFailure(
      pool,
      job,
      worker,
      'transcript_corrected',
      'This transcript has been corrected by a person; a model transcript will not replace it.',
      false,
      broadcaster,
    );
  }
  const applied = outcome === 'applied';

  await withSystemTransaction(pool, async (client) => {
    await holdJobLease(client, job, worker.servicePrincipalId);
    await client.query('SELECT finish_ai_job($1,$2,$3,true,false,NULL,NULL,$4,$5,$6,$7::jsonb)', [
      job.id,
      worker.servicePrincipalId,
      job.attempts,
      completion.modelId ?? null,
      completion.promptVersion ?? null,
      completion.durationMs ?? null,
      // The counts, never the words (§24).
      JSON.stringify({
        applied,
        segments: output.segments.length,
        speakers: output.speaker_count,
        language: output.language,
      }),
    ]);
  });

  /*
   * The person who dictated this put their phone away minutes ago (§5.1). Raised after the
   * job is marked complete, and unable to fail it: `notifyQuietly` swallows its own errors,
   * because a transcript that landed must not be reported as a failure because its
   * announcement could not be filed.
   */
  if (applied) {
    await notifyTranscriptReady(
      pool,
      {
        organizationId: job.organization_id,
        spaceId: job.space_id,
        servicePrincipalId: worker.servicePrincipalId,
      },
      { id: evidenceId, segments: output.segments.length },
      broadcaster,
    );
  }

  return { accepted: true };
}

async function recordFailure(
  pool: Pool,
  job: {
    id: string;
    organization_id: string;
    attempts: number;
    leased_by_worker: string | null;
    space_id?: string;
    job_type?: string;
    payload?: { evidence_id?: string };
  },
  _worker: AuthenticatedWorker,
  errorCode: string,
  message: string,
  retryable: boolean,
  broadcaster?: Broadcaster,
): Promise<{ accepted: false }> {
  await withSystemTransaction(pool, async (client) => {
    await holdJobLease(client, job, _worker.servicePrincipalId);
    await client.query('SELECT finish_ai_job($1,$2,$3,false,$4,$5,$6,NULL,NULL,NULL,NULL)', [
      job.id,
      _worker.servicePrincipalId,
      job.attempts,
      retryable,
      errorCode,
      message.slice(0, 2000),
    ]);
  });

  /**
   * A voice note whose transcription will never arrive must stop saying it is in progress.
   *
   * Without this the note sits at `parsed` forever and the interface reads "Transcribing" —
   * indistinguishable from a busy worker, with the reason buried in a queue table nobody
   * looks at. The recording is unaffected: it is still stored and still playable, and that is
   * exactly what the state should then say.
   *
   * Whether this was the end of the road is the queue's decision, not the caller's — a
   * retryable failure on the final attempt is terminal too — so the status is read back
   * rather than inferred from `retryable`. It is read inside the job's own tenant context:
   * `ai_jobs` has FORCE RLS, so the same query in a context-less transaction returns nothing
   * at all and the note would silently stay stuck.
   */
  if (job.job_type === 'transcribe' && job.payload?.evidence_id && job.space_id) {
    let dead = false;
    await withTenantTransaction(
      pool,
      {
        userId: null,
        organizationId: job.organization_id,
        spaceIds: [job.space_id],
        servicePrincipalId: _worker.servicePrincipalId,
      },
      async (client) => {
        const { rows } = await client.query<{ status: string }>(
          'SELECT status FROM ai_jobs WHERE id = $1',
          [job.id],
        );
        if (rows[0]?.status !== 'dead') return;

        await client.query(
          `UPDATE evidence
              SET ingest_state = 'failed', ingest_error = $2, updated_at = now()
            WHERE id = $1 AND kind = 'audio'`,
          [job.payload!.evidence_id, `${errorCode}: ${message}`.slice(0, 500)],
        );
        dead = true;
      },
    );

    /*
     * Say so. This is the gap that made three dead recordings take days to notice: the row
     * said `failed`, the interface said "Transcribing" until someone refreshed, and nothing
     * anywhere told the person who made them. Only on the final attempt — a retryable failure
     * that will be retried is not news.
     */
    if (dead) {
      await notifyIngestFailed(
        pool,
        {
          organizationId: job.organization_id,
          spaceId: job.space_id,
          servicePrincipalId: _worker.servicePrincipalId,
        },
        { id: job.payload!.evidence_id!, reason: message },
        broadcaster,
      );
    }
  }

  return { accepted: false };
}

export async function failJob(
  pool: Pool,
  worker: AuthenticatedWorker,
  jobId: string,
  failure: { errorCode: string; message: string; retryable?: boolean },
  broadcaster?: Broadcaster,
): Promise<void> {
  const job = await withSystemTransaction(pool, async (client) => {
    // require_unexpired = false: a worker reporting its own failure after a lease lapsed is
    // still useful information, and refusing it would only lose the error message.
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      space_id: string;
      job_type: string;
      payload: { evidence_id?: string };
      attempts: number;
      leased_by_worker: string | null;
    }>('SELECT * FROM resolve_leased_job($1,$2,false)', [jobId, worker.servicePrincipalId]);
    return rows[0] ?? null;
  });
  if (!job) throw notFound();

  await recordFailure(
    pool,
    job,
    worker,
    failure.errorCode,
    failure.message,
    failure.retryable ?? true,
    broadcaster,
  );
}
