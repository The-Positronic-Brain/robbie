import { describe, expect, it } from 'vitest';
import { RobbieClient } from './index.js';

describe('deleting a note', () => {
  it('asks what it would do, then deletes, with no body', async () => {
    const asked: [string, string, unknown][] = [];
    const client = new RobbieClient({
      baseUrl: 'http://brain.test',
      organizationId: '01930000-0000-7000-8000-000000000001',
      fetchImpl: async (url, init) => {
        asked.push([init!.method!, new URL(url as string).pathname, init!.body]);
        return new Response('{}', { status: 200 });
      },
    });
    await client.noteDeletion('note');
    await client.deleteNote('note');
    expect(asked).toEqual([
      ['GET', '/v1/evidence/note/deletion', undefined],
      ['DELETE', '/v1/evidence/note', undefined],
    ]);
  });
});
