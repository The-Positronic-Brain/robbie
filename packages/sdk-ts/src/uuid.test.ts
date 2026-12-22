import { afterEach, describe, expect, it, vi } from 'vitest';
import { RobbieClient } from './index.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.unstubAllGlobals());

describe('identifiers without a secure context', () => {
  it('are whole UUIDs, and different each time', async () => {
    // What a browser gives a page served over plain HTTP from a home network address.
    const { crypto: real } = globalThis;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });

    const sent: Record<string, string>[] = [];
    const client = new RobbieClient({
      baseUrl: 'http://192.0.2.1:8080',
      organizationId: '00000000-0000-4000-8000-000000000001',
      fetchImpl: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
      },
    });
    const note = { space_id: '00000000-0000-4000-8000-000000000002', text: 'A note' };
    await client.capture(note);
    await client.capture(note);

    const ids = sent.flatMap((body) => [body.client_command_id, body.device_id]);
    expect(ids).toHaveLength(4);
    for (const id of ids) expect(id).toMatch(UUID_V4);
    expect(new Set(ids).size).toBe(4);
  });
});
