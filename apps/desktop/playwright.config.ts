import { defineConfig } from '@playwright/test';

/**
 * Desktop interface tests.
 *
 * The Rust bridge is covered by `cargo test` — containment, grants, scanning, URL handling.
 * These cover what those cannot: that the production bundle renders the bridge correctly and
 * refuses what the grants refuse.
 *
 * They run the real `vite build` output in Chromium with the Tauri IPC boundary stubbed, so
 * everything above `invoke` is the shipped code. Driving the packaged binary itself needs
 * `tauri-driver` and a WebKitWebDriver on the machine; that is worth adding when there is CI
 * to run it on, and it would not replace these — a stub is what makes "a folder without the
 * capture grant offers no way to capture" cheap to assert.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: 'http://127.0.0.1:5175', trace: 'retain-on-failure' },
  webServer: {
    command: 'pnpm vite:build && pnpm exec vite preview --host 127.0.0.1 --port 5175 --strictPort',
    url: 'http://127.0.0.1:5175',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    // A server that never answers is otherwise a bare timeout; show what it printed.
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
