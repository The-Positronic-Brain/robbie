/**
 * @robbie-brain/contracts — the single source of truth for wire shapes.
 *
 * TypeBox gives one definition three uses: runtime validation in Fastify, static TypeScript
 * types for every consumer, and the generated OpenAPI 3.1 document (spec §20.3). Keeping
 * these in one place is what makes "schemas versionados" and CI contract checks possible.
 *
 * This package holds no logic and imports nothing from the server. The SDK
 * (`@robbie-brain/sdk`) builds on it.
 */
export * from './primitives.js';
export * from './errors.js';
export * from './journal.js';
export * from './tenancy.js';
export * from './accounts.js';
export * from './agents.js';
export * from './devices.js';
export * from './attention.js';
export * from './capture.js';
export * from './uploads.js';
export * from './notes.js';
export * from './missions.js';
export * from './cognition.js';
export * from './entities.js';
export * from './context.js';
export * from './workers.js';
export * from './search.js';
export * from './audit.js';
