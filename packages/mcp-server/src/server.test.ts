import { describe, expect, it, vi } from 'vitest';
import { agentTokenProblem } from './agent-token.js';
import { McpServer } from './server.js';
import { DEFERRED_TOOLS, TOOLS } from './tools.js';

/**
 * The MCP adapter (spec §14).
 *
 * Most of what matters here is what the surface does NOT offer. §14.1 forbids a generic
 * `brain_execute`, §3.4 forbids a model accepting its own proposals, and §3.6 forbids an
 * implicit scope. A tool list is a capability grant, so these are tested as hard properties
 * rather than left to review.
 */

const okFetch = (capture: { calls: { url: string; init: RequestInit }[] }) =>
  vi.fn(async (url: string, init: RequestInit) => {
    capture.calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

const server = (fetchImpl: typeof fetch) =>
  new McpServer({
    baseUrl: 'http://brain.test',
    token: `rba_${'a'.repeat(43)}`,
    organizationId: '01930000-0000-7000-8000-0000000000a0',
    fetchImpl,
  });

describe('protocol', () => {
  it('responds to initialize with a protocol version and instructions', async () => {
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });
    const result = response!.result as { protocolVersion: string; instructions: string };
    expect(result.protocolVersion).toBeTruthy();
    // The instructions carry the two rules an agent most needs before its first call.
    expect(result.instructions).toContain('spaces you are reading from');
    expect(result.instructions).toContain('never accept them');
  });

  it('returns no response to a notification', async () => {
    // JSON-RPC notifications have no id and must not be answered; replying corrupts the
    // stream for a strict client.
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(response).toBeNull();
  });

  it('reports an unknown method rather than failing silently', async () => {
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'nonsense',
    });
    expect(response!.error?.code).toBe(-32601);
  });

  it('reports an unknown tool', async () => {
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'brain_execute', arguments: {} },
    });
    expect(response!.error?.code).toBe(-32602);
  });
});

describe('§14.1 — the tool surface is a capability grant', () => {
  it('exposes no generic execute tool', async () => {
    // "No exponer brain_execute genérico." A tool that could reach any connector would hand
    // a model the authority §16 exists to withhold.
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    });
    const names = (response!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(names).not.toContain('brain_execute');
    expect(names).not.toContain('brain_run');
  });

  it('exposes no tool that accepts or retracts a claim', async () => {
    // §3.4 — a model proposes; a person accepts. ADR 0012 — withdrawing a belief is a human
    // act with a cascade attached.
    const names = TOOLS.map((t) => t.name);
    expect(names).not.toContain('brain_accept_claim');
    expect(names).not.toContain('brain_retract_claim');
    expect(names).toContain('brain_propose_claim');
  });

  it('does not offer action proposals until the Action Kernel exists', () => {
    // Offering a tool whose proposals nothing can evaluate would be a promise the system
    // cannot keep (§16, Fase 6).
    const names = TOOLS.map((t) => t.name);
    for (const deferred of DEFERRED_TOOLS) expect(names).not.toContain(deferred);
  });

  it('requires explicit spaces on every read tool', async () => {
    // §3.6 enforced at the schema level, so a model cannot omit it by accident and the
    // failure is a clear validation error rather than a silent narrowing.
    for (const tool of TOOLS.filter((t) => t.risk === 'read')) {
      const schema = tool.inputSchema as { required?: string[] };
      expect(schema.required, `${tool.name} must require space_ids`).toContain('space_ids');
    }
  });

  it('marks read tools as read-only and nothing as destructive', async () => {
    const response = await server(okFetch({ calls: [] })).handle({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
    });
    const tools = (
      response!.result as {
        tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
      }
    ).tools;
    expect(tools.find((t) => t.name === 'brain_search')!.annotations.readOnlyHint).toBe(true);
    expect(tools.every((t) => !t.annotations.destructiveHint)).toBe(true);
  });
});

describe('calling a tool maps onto the Brain Server API', () => {
  it('sends the agent token and organization on every call', async () => {
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'brain_search', arguments: { query: 'x', space_ids: ['s1'] } },
    });
    const headers = capture.calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer rba_${'a'.repeat(43)}`);
    expect(headers['x-robbie-organization']).toBeTruthy();
  });

  it('mints an idempotency key for writes', async () => {
    // §10.4. Minted here rather than asked of the model: a reused id would silently
    // deduplicate distinct captures, and an invented malformed one would just fail.
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'brain_capture', arguments: { space_id: 's1', text: 'hello' } },
    });
    const body = JSON.parse(capture.calls[0]!.init.body as string);
    expect(body.client_command_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.kind).toBe('text');
  });

  it("labels what an agent captures as the agent's, whatever it asks for", async () => {
    // ADR 0024. The credential is a device's; without the label the capture would read as
    // something the person wrote on that device, and a search restricted to the person's
    // own words would still serve it.
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'brain_capture',
        arguments: { space_id: 's1', text: 'hello', source_type: 'user' },
      },
    });
    const body = JSON.parse(capture.calls[0]!.init.body as string);
    expect(body.source_type).toBe('model');
  });

  describe('a server configured with allowed sources', () => {
    const restricted = (fetchImpl: typeof fetch) =>
      new McpServer({
        baseUrl: 'http://brain.test',
        token: `rba_${'a'.repeat(43)}`,
        organizationId: '01930000-0000-7000-8000-0000000000a0',
        sourceTypes: ['user', 'device'],
        fetchImpl,
      });
    const search = async (args: Record<string, unknown>) => {
      const capture = { calls: [] as { url: string; init: RequestInit }[] };
      const response = await restricted(okFetch(capture)).handle({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'brain_search', arguments: { query: 'q', space_ids: ['s1'], ...args } },
      });
      return { capture, response };
    };

    it('applies the restriction when the agent names none', async () => {
      const { capture } = await search({});
      expect(JSON.parse(capture.calls[0]!.init.body as string).source_types).toEqual([
        'user',
        'device',
      ]);
    });

    it('lets the agent narrow it but never widen it', async () => {
      const { capture } = await search({ source_types: ['device', 'import'] });
      expect(JSON.parse(capture.calls[0]!.init.body as string).source_types).toEqual(['device']);
    });

    it('refuses, without calling the server, when nothing asked for is allowed', async () => {
      const { capture, response } = await search({ source_types: ['import'] });
      expect(capture.calls).toHaveLength(0);
      expect((response!.result as { isError?: boolean }).isError).toBe(true);
    });
  });

  it('does not mint an idempotency key for reads', async () => {
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'brain_search', arguments: { query: 'x', space_ids: ['s1'] } },
    });
    const body = JSON.parse(capture.calls[0]!.init.body as string);
    expect(body.client_command_id).toBeUndefined();
  });

  it('translates the flat context tool shape into the request contract', async () => {
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'brain_context',
        arguments: { mission_id: 'm1', space_ids: ['s1'], max_tokens: 8000 },
      },
    });
    const body = JSON.parse(capture.calls[0]!.init.body as string);
    expect(body.consumer.type).toBe('mcp');
    expect(body.budgets.max_tokens).toBe(8000);
    expect(body.max_tokens).toBeUndefined();
  });

  it('puts path parameters in the path and the rest in the query', async () => {
    const capture = { calls: [] as { url: string; init: RequestInit }[] };
    await server(okFetch(capture)).handle({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'brain_timeline',
        arguments: { mission_id: 'm-42', space_ids: ['s1', 's2'] },
      },
    });
    expect(capture.calls[0]!.url).toContain('/v1/missions/m-42/timeline');
    expect(capture.calls[0]!.url).toContain('space_ids=s1%2Cs2');
  });

  it('passes an API error through so the agent can correct itself', async () => {
    // A Problem Details `detail` is written to be actionable. Flattening it to "request
    // failed" would leave the agent guessing.
    const failing = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            title: 'Explicit Scope Required',
            detail: 'space_ids must name at least one space.',
          }),
          { status: 400 },
        ),
    ) as unknown as typeof fetch;

    const response = await server(failing).handle({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'brain_search', arguments: { query: 'x', space_ids: [] } },
    });
    const result = response!.result as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('at least one space');
  });
});

describe('the credential', () => {
  it('is an agent token, and nothing that would make the agent the person', () => {
    expect(agentTokenProblem(`rba_${'a'.repeat(43)}`)).toBeNull();
    for (const token of [`rbs_${'a'.repeat(43)}`, 'eyJhbGciOiJIUzI1NiJ9.e30.x', 'rba_', '']) {
      expect(agentTokenProblem(token)).toContain('POST /v1/agents');
    }
  });
});
