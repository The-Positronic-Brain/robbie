/**
 * The one credential this server takes (ADR 0029).
 *
 * A person's session or a paired device's token would work against the API, and that is the
 * problem: the server cannot tell an agent holding one from the person. So it is refused here,
 * before the first call.
 */
export function agentTokenProblem(token: string): string | null {
  // `AGENT_TOKEN_PREFIX` of @robbie-brain/domain, which this adapter does not depend on.
  if (/^rba_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return (
    'ROBBIE_MCP_TOKEN must be an agent token, which starts with `rba_`. A session or device token ' +
    'would make the agent you.\n' +
    'Create an agent while signed in: POST /v1/agents with a name and the spaces it may use ' +
    '(docs/agents.md).\n'
  );
}
