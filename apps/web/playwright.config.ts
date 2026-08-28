import { defineConfig } from '@playwright/test';

/**
 * Web smoke tests (spec §23 step 11).
 *
 * These run against a REAL Brain Server rather than mocked responses. The interesting
 * failures in this app are contract mismatches — a field renamed, a scope rule enforced
 * differently — and a mocked server cannot catch any of them.
 *
 * They skip rather than fail when no server is reachable, so `pnpm test` on a fresh checkout
 * does not require the whole stack.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: process.env.ROBBIE_WEB_URL ?? 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
  },
});
