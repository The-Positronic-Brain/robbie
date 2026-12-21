import { Type, type Static } from '@sinclair/typebox';
import { Sensitivity, Timestamp, Uuid } from './primitives.js';

/**
 * The compute worker protocol (spec §15.3).
 *
 * This is the contract with a process OUTSIDE the trust boundary. Everything here is shaped by
 * one sentence in §2.5: the worker holds no PostgreSQL credentials, leases jobs of limited
 * scope, returns typed results, and the Brain Server decides whether to accept them.
 */

export const TokenRequest = Type.Object({
  grant_type: Type.Literal('client_credentials'),
  client_id: Type.String({ minLength: 1 }),
  client_secret: Type.String({ minLength: 1 }),
});
export type TokenRequest = Static<typeof TokenRequest>;

export const TokenResponse = Type.Object({
  access_token: Type.String(),
  token_type: Type.Literal('Bearer'),
  expires_in: Type.Integer(),
});
export type TokenResponse = Static<typeof TokenResponse>;

export const WorkerRegistration = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 200 }),
  /** What this worker can do. The server routes jobs by capability (§15.2). */
  capabilities: Type.Array(Type.String(), { minItems: 1 }),
  /**
   * The most sensitive data this worker may ever see (§15.2). A worker on the owner's own
   * machine may accept `secret`; a shared cloud endpoint must not. The lease query enforces
   * it, so a worker cannot raise its own ceiling to reach protected work.
   */
  sensitivity_ceiling: Type.Optional(Sensitivity),
  version: Type.Optional(Type.String()),
});
export type WorkerRegistration = Static<typeof WorkerRegistration>;

export const WorkerRegistered = Type.Object({
  worker_id: Uuid,
  organization_id: Uuid,
  /** Echoed after clamping, so a worker can see what ceiling it was actually granted. */
  sensitivity_ceiling: Sensitivity,
});
export type WorkerRegistered = Static<typeof WorkerRegistered>;

export const HeartbeatRequest = Type.Object({ worker_id: Uuid });
export type HeartbeatRequest = Static<typeof HeartbeatRequest>;

export const LeaseRequest = Type.Object({
  worker_id: Uuid,
  capabilities: Type.Array(Type.String(), { minItems: 1 }),
  max_jobs: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 1 })),
  lease_seconds: Type.Optional(Type.Integer({ minimum: 30, maximum: 3600, default: 300 })),
});
export type LeaseRequest = Static<typeof LeaseRequest>;

/**
 * A leased unit of work.
 *
 * Note what is absent: no organization_id, no space_id, no evidence ids the worker did not
 * ask for, no database credentials. The worker is told what to compute and nothing about
 * where it sits in anyone's memory.
 */
export const LeasedJob = Type.Object({
  id: Uuid,
  job_type: Type.String(),
  payload: Type.Unknown(),
  /**
   * Where to fetch the bytes this job needs, when it needs any. Assembled at lease time and
   * never stored, because each entry is only reachable while this worker holds this lease —
   * a URL written into the queue row would still resolve after the lease had expired.
   */
  input_urls: Type.Optional(Type.Record(Type.String(), Type.String())),
  lease_until: Timestamp,
  attempt: Type.Integer(),
});
export type LeasedJob = Static<typeof LeasedJob>;

export const LeaseResponse = Type.Object({ jobs: Type.Array(LeasedJob) });
export type LeaseResponse = Static<typeof LeaseResponse>;

/**
 * A completed job. §3.4 — this is a PROPOSAL. The server validates it against the schema for
 * its job type and decides whether to accept; the worker's confidence is an input to that
 * decision, never the decision itself.
 */
export const JobCompletion = Type.Object({
  output: Type.Unknown(),
  model_id: Type.Optional(Type.String()),
  prompt_version: Type.Optional(Type.String()),
  confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  duration_ms: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type JobCompletion = Static<typeof JobCompletion>;

export const JobFailure = Type.Object({
  error_code: Type.String({ minLength: 1 }),
  message: Type.String(),
  /** False for permanent failures, so the server dead-letters instead of burning retries. */
  retryable: Type.Optional(Type.Boolean()),
});
export type JobFailure = Static<typeof JobFailure>;

/** The `embed` job's payload and expected output — validated on the way in and out. */
export const EmbedJobPayload = Type.Object({
  segments: Type.Array(Type.Object({ segment_id: Uuid, text: Type.String() }), { minItems: 1 }),
  dimensions: Type.Integer(),
});
export type EmbedJobPayload = Static<typeof EmbedJobPayload>;

export const EmbedJobOutput = Type.Object({
  embeddings: Type.Array(Type.Object({ segment_id: Uuid, vector: Type.Array(Type.Number()) }), {
    minItems: 1,
  }),
});
export type EmbedJobOutput = Static<typeof EmbedJobOutput>;

/**
 * What an `extract_claims` job returns (spec §11.3, ADR 0022).
 *
 * Every claim names the segment it came from and quotes it. The quote is the point: the server
 * checks it appears verbatim in the text the worker was shown, so a model cannot attach a
 * plausible citation to a belief the text never contained. Proposals only, always.
 */
export const ExtractClaimsJobOutput = Type.Object({
  claims: Type.Array(
    Type.Object({
      statement: Type.String({ minLength: 1, maxLength: 500 }),
      claim_type: Type.Optional(Type.String({ maxLength: 40 })),
      segment_id: Uuid,
      quote: Type.String({ minLength: 1, maxLength: 600 }),
      confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
    }),
    { maxItems: 50 },
  ),
  /**
   * The proper names the claims mention (§9.4, ADR 0025), each once. Optional, so a worker
   * from before entities is still valid. The server decides which claims an entity belongs
   * to: those whose statement names it and whose cited segment contains it.
   */
  entities: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ minLength: 1, maxLength: 120 }),
        kind: Type.String({ maxLength: 40 }),
      }),
      { maxItems: 60 },
    ),
  ),
});
export type ExtractClaimsJobOutput = Static<typeof ExtractClaimsJobOutput>;

/**
 * What an `extract_entities` job returns (ADR 0025): the proper names in the statements it
 * was given. The server links them to those claims, checking each against the claim's sources.
 */
export const ExtractEntitiesJobOutput = Type.Object({
  entities: Type.Array(
    Type.Object({
      name: Type.String({ minLength: 1, maxLength: 120 }),
      kind: Type.String({ maxLength: 40 }),
    }),
    { maxItems: 200 },
  ),
});
export type ExtractEntitiesJobOutput = Static<typeof ExtractEntitiesJobOutput>;

/**
 * What a `title_note` job returns: one short title proposed for a note that has none.
 *
 * Untrusted text. The server accepts it only after `sanitizeModelTitle` (one line, no control
 * characters, 1 to 80 characters), writes it only to the note's `auto_title`, and only while a
 * person has set no title. A reply that fails that check is ignored, not an error.
 */
export const TitleNoteJobOutput = Type.Object({
  title: Type.String({ maxLength: 2000 }),
});
export type TitleNoteJobOutput = Static<typeof TitleNoteJobOutput>;

/**
 * Spec §18 — what a `transcribe` job returns.
 *
 * A proposal, like every worker result (§3.4). The confidence is the decoder's own average
 * log-probability rescaled, not a calibrated probability that the words are right, and the
 * speaker labels are anonymous: `speaker_1`, `speaker_2`, numbered by first appearance.
 * Establishing that two voices differ is not the same as knowing whose they are (ADR 0018).
 */
export const TranscribeJobOutput = Type.Object({
  language: Type.Union([Type.String(), Type.Null()]),
  language_confidence: Type.Union([Type.Number(), Type.Null()]),
  duration_seconds: Type.Union([Type.Number(), Type.Null()]),
  speaker_count: Type.Integer({ minimum: 0 }),
  /**
   * Set when the job asked for speaker labels and the worker had no diarizer (ADR 0018).
   *
   * The transcript is still here. Diarization is an enhancement — off by default, because it
   * roughly doubles the work — and refusing to return the words because the enhancement was
   * unavailable loses the primary artefact to protect a secondary one. So the words come back
   * unlabelled, and this says so, because quietly dropping something a person asked for is the
   * other way to get it wrong.
   */
  diarization_unavailable: Type.Optional(Type.Boolean()),
  text: Type.String(),
  segments: Type.Array(
    Type.Object({
      start: Type.Number({ minimum: 0 }),
      end: Type.Number({ minimum: 0 }),
      text: Type.String(),
      // Omitted rather than null when the worker has nothing to say: it serialises with
      // `exclude_none`, so absence is the normal case for an undiarized note.
      speaker: Type.Optional(Type.String({ maxLength: 64 })),
      confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
    }),
  ),
});
export type TranscribeJobOutput = Static<typeof TranscribeJobOutput>;
