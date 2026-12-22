/**
 * `robbie-mcp` — the stdio entrypoint an agent launches (spec §14.2, §14.3).
 *
 * Configured through the environment rather than flags, because an MCP client launches this
 * as a subprocess and a credential on a command line ends up in process listings.
 */
import { agentTokenProblem } from './agent-token.js';
import { runStdio } from './server.js';

const baseUrl = process.env.ROBBIE_API_URL ?? 'http://localhost:8080';
const token = process.env.ROBBIE_MCP_TOKEN;
const organizationId = process.env.ROBBIE_ORGANIZATION_ID;
// ADR 0024: e.g. `user,device` to let the agent search only what the person wrote themselves.
const sourceTypes = process.env.ROBBIE_MCP_SOURCE_TYPES?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (!token || !organizationId) {
  // stderr, not stdout: stdout is the JSON-RPC channel and anything else on it corrupts the
  // stream for the client.
  process.stderr.write(
    'robbie-mcp: ROBBIE_MCP_TOKEN and ROBBIE_ORGANIZATION_ID are required.\n' +
      'Create an agent on the Brain Server and use its token (docs/agents.md); never a ' +
      'session or device token.\n',
  );
  process.exit(1);
}
const problem = agentTokenProblem(token);
if (problem) {
  process.stderr.write(`robbie-mcp: ${problem}`);
  process.exit(1);
}

await runStdio({
  baseUrl,
  token,
  organizationId,
  ...(sourceTypes && sourceTypes.length > 0 ? { sourceTypes } : {}),
});
