import { describe, expect, it } from 'vitest';
import { RobbieClient } from './index.js';

describe('renameNote', () => {
  it('sends the name, or null to clear it', async () => {
    const seen: [string, string, unknown][] = [];
    const client = new RobbieClient({
      baseUrl: 'http://server.test',
      organizationId: '01930000-0000-7000-8000-000000000001',
      fetchImpl: async (url, init) => {
        seen.push([init!.method!, String(url), JSON.parse(String(init!.body))]);
        return Response.json({ title: 'Porto', title_is_auto: false });
      },
    });
    await client.renameNote('e1', 'Porto');
    await client.renameNote('e1', null);
    expect(seen).toEqual([
      ['PATCH', 'http://server.test/v1/evidence/e1', { title: 'Porto' }],
      ['PATCH', 'http://server.test/v1/evidence/e1', { title: null }],
    ]);
  });
});
