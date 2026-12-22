import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import {
  entitiesForClaim,
  entityKey,
  hashPayload,
  isEntityKind,
  normaliseStatement,
  quoteIsGrounded,
} from '@robbie-brain/domain';
import { executeCommand } from '../../journal/application/command-bus.js';
import { proposeClaimHandler } from '../../cognition/application/handlers.js';
import { loadEntityGroups } from '../../cognition/application/entity-handlers.js';
import { holdJobLease } from './lease-fence.js';
import {
  StaleReading,
  requireCurrentReading,
  rereadNoteHandler,
  sensitivityRank,
  type GroundedClaim,
  type ReadSegments,
} from './reread-note.js';

/**
 * Turn an `extract_claims` result into claim *proposals* (spec §11.3, ADR 0022).
 *
 * The model is an untrusted extractor. What it returns is checked, claim by claim, before the
 * Brain Server lets any of it near the belief store:
 *
 *   - the segment must be one the job actually carried (a worker cannot cite what it was never
 *     shown);
 *   - the quotation must appear verbatim in that segment's text — fabricated provenance is
 *     rejected, not down-weighted;
 *   - the model lists the entities once for the whole job; one is linked to a claim only when
 *     the claim's statement names it AND the cited segment (its text or its speaker label)
 *     contains it, as whole words. The model cannot introduce a person the note never
 *     mentioned, nor attach one to a claim that does not name them. When a person has already
 *     declared the listed name to be one of several names for the same thing in this space
 *     (ADR 0025), the source may contain any of them instead;
 *   - a restatement of something already believed or proposed in the space is skipped, so a
 *     re-run or a re-ingest does not bury the review queue in duplicates.
 *
 * A result is also refused whole when a person corrected the note after the job was made: a
 * reading of old words never lands (ADR 0028). The current reading of a note that was corrected
 * is applied in one transaction and replaces the undecided proposals of the reading before it
 * (reread-note.ts); any other reading only adds.
 *
 * What survives goes through the ordinary `claim.propose` command, as the worker's service
 * principal. Nothing here can accept a claim: that stays with a person (§3.4, ADR 0006).
 */

export interface ExtractionJob {
  id: string;
  /** The attempt the completion was resolved for; a write for any other is refused. */
  attempts: number;
  organization_id: string;
  space_id: string;
  payload: ReadSegments;
}

export interface ExtractionOutcome {
  proposed: number;
  rejectedUngrounded: number;
  rejectedUnknownSegment: number;
  duplicates: number;
  /** Entities the model listed that ended up linked to no proposed claim. */
  entitiesUnlinked: number;
  /** The note was corrected after this job was made: nothing was applied (ADR 0028). */
  stale?: boolean;
  /** For the reading of a corrected note: undecided proposals it confirmed, and replaced. */
  kept?: number;
  superseded?: number;
  /** New wordings of accepted claims, offered as corrections. */
  corrections?: number;
  /** Proposals this reading left in review with a warning. */
  marked?: number;
}

export interface ProposedFromModel {
  statement: string;
  claim_type?: string | undefined;
  segment_id: string;
  quote: string;
  confidence?: number | undefined;
}

const CLAIM_TYPES = new Set([
  'fact',
  'assumption',
  'constraint',
  'preference',
  'definition',
  'procedure',
]);
const MAX_CLAIMS_PER_JOB = 25;

/** A stable UUID from a string, so a retried job replays its commands instead of duplicating. */
function deterministicUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function applyExtraction(
  pool: Pool,
  job: ExtractionJob,
  worker: { servicePrincipalId: string },
  claims: readonly ProposedFromModel[],
  provenance: { modelId?: string | undefined; promptVersion?: string | undefined },
  listed: readonly { name: string; kind: string }[] = [],
): Promise<ExtractionOutcome> {
  const outcome: ExtractionOutcome = {
    proposed: 0,
    rejectedUngrounded: 0,
    rejectedUnknownSegment: 0,
    duplicates: 0,
    entitiesUnlinked: 0,
  };
  const shown = new Map((job.payload.segments ?? []).map((s) => [s.segment_id, s.text]));
  const speakerOf = new Map(
    (job.payload.segments ?? []).map((s) => [s.segment_id, s.speaker ?? '']),
  );

  const tenant = {
    userId: null,
    organizationId: job.organization_id,
    spaceIds: [job.space_id],
    servicePrincipalId: worker.servicePrincipalId,
  };

  const RANK = ['public', 'internal', 'confidential', 'secret'] as const;
  const higher = (a: string, b: string) =>
    RANK.indexOf(a as never) >= RANK.indexOf(b as never) ? a : b;

  // A derived claim is at least as sensitive as what it was derived from. The proposal command
  // defaults to 'internal', which would turn a claim read from a confidential or secret segment
  // into something a lower-ceiling consumer can retrieve: the extraction would be a downgrade.
  const sourceOf = await withTenantTransaction(pool, tenant, async (client) => {
    const { rows } = await client.query<{
      id: string;
      evidence_id: string;
      sensitivity: string;
    }>(
      `SELECT s.id, s.evidence_id,
              CASE GREATEST(array_position(ARRAY['public','internal','confidential','secret'], s.sensitivity),
                            array_position(ARRAY['public','internal','confidential','secret'], e.sensitivity))
                WHEN 1 THEN 'public' WHEN 2 THEN 'internal' WHEN 3 THEN 'confidential' ELSE 'secret'
              END AS sensitivity
       FROM document_segments s JOIN evidence e ON e.id = s.evidence_id
       WHERE s.id = ANY($1::uuid[]) AND s.deleted_at IS NULL`,
      [[...shown.keys()]],
    );
    return new Map(rows.map((r) => [r.id, r]));
  });
  const evidenceOf = new Map([...sourceOf].map(([id, r]) => [id, r.evidence_id]));

  // The names a person has said are one thing, for the listed entities that already exist in
  // THIS space. Read once: they only widen which source names ground a listed name, and are not
  // part of the command key below, so a retry replays whatever the groups say by then. They are read in an earlier transaction than
  // the proposal on purpose: a split landing in between equals the job finishing just before it,
  // and links survive splits.
  const groups = await withTenantTransaction(pool, tenant, (client) =>
    loadEntityGroups(
      client,
      job.space_id,
      listed.flatMap((e) =>
        typeof e.name === 'string' && entityKey(e.name) ? [entityKey(e.name)] : [],
      ),
    ),
  );

  const grounded: GroundedClaim[] = [];
  for (const claim of claims.slice(0, MAX_CLAIMS_PER_JOB)) {
    const source = shown.get(claim.segment_id);
    const evidenceId = evidenceOf.get(claim.segment_id);
    if (source === undefined || evidenceId === undefined) {
      outcome.rejectedUnknownSegment += 1;
      continue;
    }
    if (!quoteIsGrounded(claim.quote, source)) {
      outcome.rejectedUngrounded += 1;
      continue;
    }
    // Named by the statement, and present in what was shown: the label counts, because a
    // diarized "I" is written with the speaker's name (extract-v4) and that name is data the
    // model was shown, not something it made up.
    const entities = entitiesForClaim(
      listed,
      claim.statement,
      `${source}\n${speakerOf.get(claim.segment_id) ?? ''}`,
      groups,
    );
    grounded.push({
      proposal: {
        statement: claim.statement.trim(),
        // The model names a type; an unknown one is dropped rather than trusted.
        ...(claim.claim_type && CLAIM_TYPES.has(claim.claim_type)
          ? { claimType: claim.claim_type }
          : {}),
        ...(claim.confidence !== undefined ? { confidence: claim.confidence } : {}),
        ...(provenance.modelId ? { modelId: provenance.modelId } : {}),
        ...(provenance.promptVersion ? { promptVersion: provenance.promptVersion } : {}),
        // Never lower than the source, and never lower than 'internal'.
        sensitivity: higher(sourceOf.get(claim.segment_id)?.sensitivity ?? 'internal', 'internal'),
        jobId: job.id,
        support: [{ evidenceId, segmentId: claim.segment_id, excerpt: claim.quote }],
        ...(entities.kept.length > 0 ? { entities: entities.kept } : {}),
      },
    });
  }
  const linkedKeys = new Set<string>();
  const countLinked = ({ proposal }: GroundedClaim) => {
    for (const e of proposal.entities ?? []) linkedKeys.add(entityKey(e.name));
  };

  const command = {
    organizationId: job.organization_id,
    spaceId: job.space_id,
    actor: { type: 'service_principal' as const, id: worker.servicePrincipalId },
    ofJob: true,
  };

  try {
    const note = await withTenantTransaction(pool, tenant, (client) =>
      requireCurrentReading(client, job.payload),
    );
    if (note.textVersion > 1 && note.evidenceIds.length === 1) {
      const evidenceId = note.evidenceIds[0]!;
      const reread = await executeCommand(
        pool,
        {
          ...command,
          // Per job and per result, so a retry replays and a retry that reads something else
          // does not collide with it.
          clientCommandId: deterministicUuid(`reread:${job.id}:${hashPayload(grounded)}`),
          commandType: 'transcript.reread',
          payload: { evidenceId, jobId: job.id, claims: grounded },
        },
        async (client, input) => {
          await holdJobLease(client, job, worker.servicePrincipalId);
          await requireCurrentReading(client, job.payload);
          return rereadNoteHandler(client, input);
        },
      );
      const { proposed, duplicates, ...rest } = reread.result;
      Object.assign(outcome, { proposed, duplicates }, rest);
      grounded.forEach(countLinked);
    } else {
      await proposeEach();
    }
  } catch (error) {
    if (!(error instanceof StaleReading)) throw error;
    outcome.stale = true;
    // A correction made by this version of the server queued its own reading. A job without a
    // version may date from before it did.
    if (job.payload.text_version === undefined) await queueReading();
    return outcome;
  }

  /** A first reading only adds: each claim in its own transaction, skipping what is held. */
  async function proposeEach(): Promise<void> {
    const existing = await withTenantTransaction(pool, tenant, async (client) => {
      const { rows } = await client.query<{ statement: string; sensitivity: string }>(
        `SELECT statement, sensitivity FROM claims
         WHERE space_id = $1 AND deleted_at IS NULL AND retracted_at IS NULL
           AND review_state IN ('proposed','tentative','accepted')`,
        [job.space_id],
      );
      // The most sensitive existing claim per wording.
      const byWording = new Map<string, number>();
      for (const r of rows) {
        const key = normaliseStatement(r.statement);
        byWording.set(key, Math.max(byWording.get(key) ?? -1, sensitivityRank(r.sensitivity)));
      }
      return byWording;
    });

    for (const claim of grounded) {
      const { proposal } = claim;
      const key = normaliseStatement(proposal.statement);
      const { sensitivity } = proposal;
      // A restatement is a duplicate only of a claim at least as sensitive. The same sentence
      // read from a secret source must not be absorbed by an existing internal claim: that claim
      // is retrievable by consumers who may not see the source, and it would carry no trace
      // of the more restricted support. It is proposed again, at the source's own level.
      if ((existing.get(key) ?? -1) >= sensitivityRank(sensitivity)) {
        outcome.duplicates += 1;
        continue;
      }
      existing.set(key, sensitivityRank(sensitivity));
      countLinked(claim);
      // Part of the command key, for the same reason as sensitivity: a retry whose model names
      // different entities carries a different payload and must not collide with the first.
      const entityPart = (proposal.entities ?? []).map((e) => `${e.kind}:${e.name}`).join('|');

      await executeCommand(
        pool,
        {
          ...command,
          // Sensitivity is part of the key: the payload carries it, and a source reclassified
          // between attempts must propose at the new level, not collide with the old payload on a
          // reused key and fail the job.
          // Deterministic per job AND claim: a retry replays rather than proposing twice, and a
          // retry whose model words things differently proposes the new wording instead of
          // colliding with the old one on a reused key.
          clientCommandId: deterministicUuid(
            `extract:${job.id}:${proposal.support[0]!.segmentId}:${sensitivity}:${key}` +
              (entityPart ? `:${entityPart}` : ''),
          ),
          commandType: 'claim.propose',
          payload: proposal,
        },
        // The lease is held in the proposal's own transaction: a job whose lease expired, or
        // that was reclassified, since the sensitivity above was read proposes nothing at it.
        // So is the note: one corrected since the last claim stops the rest.
        async (client, input) => {
          await holdJobLease(client, job, worker.servicePrincipalId);
          await requireCurrentReading(client, job.payload);
          return proposeClaimHandler(client, input);
        },
      );
      outcome.proposed += 1;
    }
  }

  async function queueReading(): Promise<void> {
    await withTenantTransaction(pool, tenant, async (client) => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      for (const evidenceId of new Set(evidenceOf.values())) {
        await client.query(
          `INSERT INTO outbox_jobs (organization_id, space_id, job_type, payload)
           VALUES ($1, $2, 'transcript.reread', $3)`,
          [job.organization_id, job.space_id, JSON.stringify({ evidence_id: evidenceId })],
        );
      }
    });
  }

  const listedKeys = new Set(
    listed.flatMap((e) =>
      typeof e.name === 'string' && isEntityKind(e.kind) && entityKey(e.name)
        ? [entityKey(e.name)]
        : [],
    ),
  );
  outcome.entitiesUnlinked = [...listedKeys].filter((k) => !linkedKeys.has(k)).length;
  return outcome;
}
