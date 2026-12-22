/**
 * Every route an agent's token opens (ADR 0029): what the MCP tools call, and nothing else.
 *
 * The auth hook refuses an agent anywhere else, so a new route is closed to agents until somebody
 * adds it here on purpose. `tests/integration/agent-identity.test.ts` goes through every registered
 * route and fails when this list and what an agent reaches are not the same.
 */
export const AGENT_ROUTES: ReadonlySet<string> = new Set([
  'POST /v1/search',
  'POST /v1/context/compile',
  'GET /v1/claims/:id/provenance',
  'GET /v1/missions/:id/timeline',
  'POST /v1/captures',
  'POST /v1/claims/proposals',
  'POST /v1/decisions',
  'POST /v1/outcomes',
]);
