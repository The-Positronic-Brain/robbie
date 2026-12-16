import { appConfig, createPool } from '@robbie-brain/db';
import { buildApp } from './app.js';
import { loadConfig } from './platform/config.js';

/**
 * brain-api entrypoint (spec §4 deployable 1: HTTP, WebSocket, auth, commands, queries).
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(appConfig());
  const { app } = await buildApp({ config, pool });

  // Drain in-flight requests before exiting so a deploy does not abort a command mid-write.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void (async () => {
        app.log.info(`${signal} received, shutting down`);
        await app.close();
        await pool.end();
        process.exit(0);
      })();
    });
  }

  await app.listen({ host: config.host, port: config.port });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
