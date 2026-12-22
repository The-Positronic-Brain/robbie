import { randomUUID } from 'node:crypto';
import { createPool, workerConfig } from '@robbie-brain/db';
import { leaseJobs, runJob, type JobHandler } from './queue.js';
import { captureIndexHandler } from './handlers/capture-index.js';
import { audioTranscribeHandler } from './handlers/audio-transcribe.js';
import { transcriptExtractHandler } from './handlers/transcript-extract.js';
import { evidenceRetitleHandler } from './handlers/evidence-retitle.js';
import { transcriptReembedHandler } from './handlers/transcript-reembed.js';
import { transcriptRereadHandler } from './handlers/transcript-reread.js';
import { objectRemoveHandler } from './handlers/object-remove.js';

/**
 * brain-worker (spec §4 deployable 2: deterministic jobs, ingestion, parsing, indexing).
 *
 * This process runs jobs the Brain Server can execute itself. It is NOT the compute worker of
 * §2.5 — that one is `ai-worker`, holds no database credentials, and leases jobs over HTTP.
 * The distinction matters: this process is inside the trust boundary and connects to
 * PostgreSQL; that one is outside it and never does.
 */

const HANDLERS: Record<string, JobHandler> = {
  'capture.index': captureIndexHandler,
  'audio.transcribe': audioTranscribeHandler,
  'transcript.reembed': transcriptReembedHandler,
  'evidence.retitle': evidenceRetitleHandler,
  'transcript.extract': transcriptExtractHandler,
  'transcript.reread': transcriptRereadHandler,
  'object.remove': objectRemoveHandler,
};

const POLL_INTERVAL_MS = Number.parseInt(process.env.ROBBIE_WORKER_POLL_MS ?? '500', 10);
const workerId = `${process.env.HOSTNAME ?? 'worker'}-${randomUUID().slice(0, 8)}`;

/** IDs and outcomes only — never job payloads, which carry tenant content (spec §24). */
function log(message: string, fields: Record<string, unknown> = {}): void {
  console.warn(JSON.stringify({ level: 'info', worker_id: workerId, message, ...fields }));
}

async function main(): Promise<void> {
  const pool = createPool(workerConfig());
  const jobTypes = Object.keys(HANDLERS);
  let running = true;

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      log('shutdown requested', { signal });
      running = false;
    });
  }

  log('worker started', { job_types: jobTypes, poll_interval_ms: POLL_INTERVAL_MS });

  while (running) {
    let leased = 0;
    try {
      const jobs = await leaseJobs(pool, jobTypes, { workerId });
      leased = jobs.length;

      for (const job of jobs) {
        const handler = HANDLERS[job.jobType];
        if (!handler) {
          log('no handler for job type', { job_id: job.id, job_type: job.jobType });
          continue;
        }
        await runJob(pool, job, handler, log);
      }
    } catch (error) {
      // A failure to reach the database must not kill the process: the deployment profiles in
      // §21.1 expect the host to sleep and wake, and the worker should simply resume.
      log('lease cycle failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Back off only when idle, so a burst is drained without an artificial delay per job.
    if (leased === 0 && running) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }

  await pool.end();
  log('worker stopped');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
