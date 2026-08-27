import { defineConfig } from 'vitest/config';

/**
 * Three projects, three cost profiles:
 *   unit        — no I/O, runs on every save
 *   integration — real PostgreSQL via Testcontainers
 *   rls         — the multi-tenant non-interference matrix (spec §8.4)
 *
 * `rls` is deliberately a separate project so CI reports it as its own job. The day it
 * turns red is the day nothing else in the pipeline matters.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/**/*.test.ts', 'services/brain-*/src/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'rls',
          include: ['tests/rls/**/*.test.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
