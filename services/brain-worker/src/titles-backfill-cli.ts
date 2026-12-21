/**
 * One-shot: give titles to notes captured before they were derived (migration 0031).
 *
 *   pnpm titles:backfill            deterministic titles (first sentence), no model
 *   pnpm titles:backfill --model    also queue a `title_note` job per untitled note, for a worker
 *                                   that announces that capability (see ROBBIE_MODEL_TITLES_ENABLED)
 *
 * Needs ROBBIE_MIGRATOR_DATABASE_URL (to list spaces) and the worker database URL the
 * brain-worker uses (ROBBIE_WORKER_DATABASE_URL, or ROBBIE_DATABASE_URL). Safe to run again.
 */
import { createPool, migratorConfig, workerConfig } from '@robbie-brain/db';
import { backfillTitles } from './titles-backfill.js';

async function main(): Promise<void> {
  const model = process.argv.includes('--model');
  const listPool = createPool(migratorConfig());
  const workPool = createPool(workerConfig());
  try {
    const result = await backfillTitles({ listPool, workPool }, { model });
    console.warn(JSON.stringify({ model, ...result }));
  } finally {
    await Promise.allSettled([listPool.end(), workPool.end()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
